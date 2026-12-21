import { rename, unlink } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";

import type { ErrorCode } from "@reelvault/sdk/common";

import { serverConfig } from "@/config/server/server.config";
import { sidecarSyncService } from "@/modules/metadata-sidecars/sidecar-sync.service";
import { forgetSubtitleInfo } from "@/modules/subtitles/info/subtitle-info.cache";
import { librariesRepository } from "@/repositories/libraries/libraries.repository";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { invalidateCatalogLists } from "@/services/catalog/catalog.utils";
import { mediaFilesLog } from "@/services/media/media-files/media-files.logger";
import { withTimeout } from "@/utils/async/promise.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { isRegularFile } from "@/utils/filesystem/file.utils";
import { isSubpath, resolveConfinedRealPath, resolveWithin } from "@/utils/filesystem/path.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";

import { refresh } from "./refresh.service";
import { deleteOne } from "./remove.service";

const PATH_SEGMENTS = /[\\/]/;

interface ActiveRoot {
	libraryId: string;
	path: string;
}

function invalidLocation(code: ErrorCode): DomainError {
	// Paths are deliberately absent: a plugin must not get a filesystem probe
	// through an error message, only a stable code.
	return new DomainError("validation", "Media write target is not inside an active library", { code });
}

function collisionError(): DomainError {
	return new DomainError("conflict", "Media write target is already in use", { code: "plugin.media.target_collision" });
}

async function activeRoots(): Promise<ActiveRoot[]> {
	const paths = await librariesRepository.findActiveLibraryPaths();

	return paths.filter((path) => path.isActive).map((path) => ({ libraryId: path.libraryId, path: path.path }));
}

function rejectTraversal(value: string, code: ErrorCode): void {
	if (value.split(PATH_SEGMENTS).includes("..")) throw invalidLocation(code);
}

// Relocation renames/deletes files, so it judges confinement against roots
// resolved on this call rather than the single-shot TTL cache.
async function confine(path: string, roots: readonly string[], code: ErrorCode): Promise<string> {
	const result = await resolveConfinedRealPath(path, roots, { freshRoots: true });
	if (result.status !== "confined") throw invalidLocation(code);

	return result.path;
}

/**
 * Resolves a move directory to a real path inside an active root of the file's
 * own library. A plugin move must not re-home a file into another library while
 * the row keeps its original `libraryId`.
 */
async function resolveTargetDirectory(targetDirectory: string, mediaFileLibraryId: string, roots: readonly ActiveRoot[]): Promise<string> {
	rejectTraversal(targetDirectory, "plugin.media.traversal");
	const libraryRoots = roots.filter((root) => root.libraryId === mediaFileLibraryId);
	const rootPaths = libraryRoots.map((root) => root.path);
	let candidate: string | undefined;
	if (isAbsolute(targetDirectory)) {
		candidate = resolve(targetDirectory);
		if (!rootPaths.some((root) => isSubpath(candidate ?? "", root))) throw invalidLocation("plugin.media.target_invalid");
	} else {
		for (const root of libraryRoots) {
			candidate = resolveWithin(root.path, targetDirectory);
			if (candidate) break;
		}
		if (!candidate) throw invalidLocation("plugin.media.target_invalid");
	}

	return await confine(candidate, rootPaths, "plugin.media.target_invalid");
}

async function assertNoCollision(targetPath: string, roots: readonly string[]): Promise<void> {
	const real = await resolveConfinedRealPath(targetPath, roots, { freshRoots: true });
	if (real.status === "confined" || real.status === "escaped") throw collisionError();
	if ((await mediaRepository.findIdByFilePath(targetPath)) !== undefined) throw collisionError();
}

/**
 * Moves or renames a library file, then updates its row with the same hooks an
 * admin edit runs. Both the source and the target are confined to active
 * library roots after following symlinks.
 */
export async function relocate(
	mediaFileId: string,
	target: { directory?: string | undefined; fileName?: string | undefined },
	context?: AdminAuditContext,
): Promise<void> {
	await runSafely(mediaFilesLog, "pluginRelocate", async () => {
		const mediaFile = await mediaRepository.findByIdForRead(mediaFileId, {
			fields: "id,libraryId,metadataId,filePath,fileName",
		});
		if (!mediaFile) throw new DomainError("not_found", "MediaFile not found", { code: "entity.not_found" });

		if (target.fileName !== undefined) rejectTraversal(target.fileName, "plugin.media.traversal");
		const roots = await activeRoots();
		const rootPaths = roots.map((root) => root.path);
		const source = await confine(mediaFile.filePath, rootPaths, "plugin.media.source_invalid");
		let directory = dirname(source);
		if (target.directory !== undefined) directory = await resolveTargetDirectory(target.directory, mediaFile.libraryId, roots);
		const fileName = target.fileName ?? mediaFile.fileName;
		const targetPath = join(directory, fileName);
		if (!isSubpath(targetPath, directory)) throw invalidLocation("plugin.media.target_invalid");

		// awaits: sequential — the target is checked before the file is moved, and the row follows the file
		await assertNoCollision(targetPath, rootPaths);
		await withTimeout(rename(source, targetPath), serverConfig.plugins.runtime.writeTimeoutMs, "Plugin media rename");
		await mediaRepository.updatePaths(mediaFileId, targetPath, fileName);

		librariesRepository.clearStatsCache();
		invalidateCatalogLists();
		await forgetSubtitleInfo(mediaFileId);
		sidecarSyncService.scheduleSync(mediaFile.metadataId);
		try {
			await refresh(mediaFileId, context);
		} catch (error) {
			// The row and the file already moved; a queue outage must not turn a
			// successful relocation into a failure reported to the plugin.
			mediaFilesLog.logger.warn("Plugin media refresh could not be queued", { error });
		}

		recordAuditSafe(
			{
				action: "update",
				resourceType: "media_file",
				resourceId: mediaFileId,
				before: { filePath: mediaFile.filePath, fileName: mediaFile.fileName },
				after: { filePath: targetPath, fileName },
				context,
			},
			mediaFilesLog.logger,
		);
	});
}

/** Removes the media file row; optionally the confined file on disk as well. */
export async function remove(mediaFileId: string, deleteFileOnDisk: boolean, context?: AdminAuditContext): Promise<void> {
	await runSafely(mediaFilesLog, "pluginRemove", async () => {
		const mediaFile = await mediaRepository.findByIdForRead(mediaFileId, { fields: "id,filePath" });
		if (!mediaFile) throw new DomainError("not_found", "MediaFile not found", { code: "entity.not_found" });

		let fileToDelete: string | undefined;
		if (deleteFileOnDisk) {
			const rootPaths = (await activeRoots()).map((root) => root.path);
			fileToDelete = await confine(mediaFile.filePath, rootPaths, "plugin.media.source_invalid");
		}
		await deleteOne(mediaFileId, context);
		if (fileToDelete && (await isRegularFile(fileToDelete))) {
			await withTimeout(unlink(fileToDelete), serverConfig.plugins.runtime.writeTimeoutMs, "Plugin media delete");
		}
	});
}

export { invalidLocation };
