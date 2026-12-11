import { systemResourcesService } from "@/config/system-resources.service";
import type { SidecarStorageLibrary, SidecarStorageMediaFile } from "@/modules/metadata-sidecars/sidecar.types";
import { SidecarMetadataStorageService } from "@/modules/metadata-sidecars/sidecar-metadata-storage.service";
import { sidecarMetadataWriter } from "@/modules/metadata-sidecars/sidecar-metadata-writer.runtime";
import { librariesRepository } from "@/repositories/libraries/libraries.repository";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { invalidateOrphanSidecarReport } from "@/services/admin/sidecars/orphan-sidecars/orphan-sidecars.detector";
import { chunk } from "@/utils/array/array.utils";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { DomainError, errorMessage } from "@/utils/errors/domain.errors";
import { fileExists, isRegularFile } from "@/utils/filesystem/file.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";
import { sidecarRebuildLog } from "./sidecar-rebuild.logger";
import {
	REBUILD_BATCH_SIZE,
	REBUILD_MAX_MEDIA_FILES,
	REBUILD_MAX_REPORTED_MISSING_PATHS,
	REBUILD_MAX_TITLES,
	type SidecarDryRunResult,
	type SidecarRebuildRequest,
	type SidecarRebuildResult,
} from "./sidecar-rebuild.types";
import { PlanningSidecarWriter } from "./sidecar-rebuild.writer";

const ID_REGEX = /^[A-Za-z0-9_-]{1,128}$/;

interface RebuildGroup {
	readonly library: SidecarStorageLibrary;
	readonly byTitle: Map<string, SidecarStorageMediaFile[]>;
}

interface ResolvedRebuild {
	readonly groups: RebuildGroup[];
	readonly titleCount: number;
	readonly missingMediaPathCount: number;
	readonly missingMediaPaths: string[];
}

function assertId(id: string, parameter: string): void {
	if (!ID_REGEX.test(id)) {
		throw new DomainError("validation", `Invalid sidecar rebuild ${parameter}: ${id}`, {
			code: "sidecar.invalid_id",
			params: { parameter, id },
		});
	}
}

function assertScope(request: SidecarRebuildRequest): void {
	const hasLibrary = request.libraryId !== undefined;
	const hasTitles = request.metadataIds !== undefined && request.metadataIds.length > 0;
	if (hasLibrary === hasTitles) {
		throw new DomainError("validation", "A sidecar rebuild needs a library or a list of titles", {
			code: "sidecar.rebuild_scope_invalid",
		});
	}
	if (hasLibrary) {
		assertId(request.libraryId ?? "", "libraryId");
	} else {
		for (const id of request.metadataIds ?? []) assertId(id, "metadataId");
		if ((request.metadataIds?.length ?? 0) > REBUILD_MAX_TITLES) {
			throw new DomainError("validation", `A sidecar rebuild accepts at most ${REBUILD_MAX_TITLES} titles`, {
				code: "sidecar.rebuild_limit_exceeded",
				params: { limit: REBUILD_MAX_TITLES },
			});
		}
	}
}

async function toStorageLibrary(libraryId: string): Promise<SidecarStorageLibrary> {
	const library = await librariesRepository.findWithPaths(libraryId);
	if (!library) {
		throw new DomainError("not_found", `Library not found for sidecar rebuild: ${libraryId}`, {
			code: "sidecar.library_not_found",
			params: { libraryId },
		});
	}

	return {
		metadataStorageMode: library.metadataStorageMode,
		sidecarFlavor: library.sidecarFlavor,
		paths: library.paths.map((path) => ({ path: path.path, metadataStorageMode: path.metadataStorageMode })),
	};
}

async function resolveRebuild(request: SidecarRebuildRequest): Promise<ResolvedRebuild> {
	assertScope(request);

	const rows = await mediaRepository.findSidecarRebuildRows({
		libraryId: request.libraryId,
		metadataIds: request.metadataIds,
		limit: REBUILD_MAX_MEDIA_FILES + 1,
	});
	if (rows.length > REBUILD_MAX_MEDIA_FILES) {
		throw new DomainError("validation", `A sidecar rebuild accepts at most ${REBUILD_MAX_MEDIA_FILES} media files`, {
			code: "sidecar.rebuild_limit_exceeded",
			params: { limit: REBUILD_MAX_MEDIA_FILES },
		});
	}

	if (request.metadataIds !== undefined) {
		const found = new Set(rows.map((row) => row.metadataId));
		const firstMissing = request.metadataIds.find((id) => !found.has(id));
		if (firstMissing !== undefined) {
			throw new DomainError("not_found", `No media file for sidecar rebuild: ${firstMissing}`, {
				code: "sidecar.title_not_found",
				params: { metadataId: firstMissing },
			});
		}
	}

	const groupIds = [...new Set(rows.map((row) => row.libraryId))];
	const libraries = await mapConcurrent(
		groupIds,
		Math.max(1, systemResourcesService.getIoConcurrency()),
		async (id) => await toStorageLibrary(id),
	);
	const byLibraryId = new Map(libraries.map((library, index) => [groupIds[index] ?? "", library]));
	const groups: RebuildGroup[] = [];
	for (const libraryId of groupIds) {
		const library = byLibraryId.get(libraryId);
		if (!library) continue;
		const byTitle = new Map<string, SidecarStorageMediaFile[]>();
		for (const row of rows) {
			if (row.libraryId !== libraryId) continue;
			const files = byTitle.get(row.metadataId) ?? [];
			files.push({
				filePath: row.filePath,
				metadataId: row.metadataId,
				movieId: row.movieId,
				episodeId: row.episodeId,
			});
			byTitle.set(row.metadataId, files);
		}
		groups.push({ library, byTitle });
	}

	// A rebuild reads the database, not the media. Missing files are reported,
	// never treated as a failed run.
	const presence = await mapConcurrent(rows, systemResourcesService.getIoConcurrency(), async (row) => ({
		filePath: row.filePath,
		present: await isRegularFile(row.filePath),
	}));
	const missingMediaPaths = presence.filter((item) => !item.present).map((item) => item.filePath);

	return {
		groups,
		titleCount: groups.reduce((count, group) => count + group.byTitle.size, 0),
		missingMediaPathCount: missingMediaPaths.length,
		missingMediaPaths: missingMediaPaths.slice(0, REBUILD_MAX_REPORTED_MISSING_PATHS),
	};
}

async function countExisting(paths: Iterable<string>): Promise<number> {
	const existing = await mapConcurrent([...paths], systemResourcesService.getIoConcurrency(), async (path) => await fileExists(path));

	return existing.filter(Boolean).length;
}

async function runRebuild(
	request: SidecarRebuildRequest,
	context: AdminAuditContext | undefined,
	resourceType: string,
): Promise<SidecarRebuildResult> {
	return await runSafely(sidecarRebuildLog, "rebuildSidecars", async () => {
		const resolved = await resolveRebuild(request);
		const noOverwrite = request.noOverwrite === true;
		const storage = new SidecarMetadataStorageService(sidecarMetadataWriter);
		let written = 0;
		let skipped = 0;
		let failed = 0;

		for (const group of resolved.groups) {
			for (const batch of chunk([...group.byTitle.values()], REBUILD_BATCH_SIZE)) {
				const batchResults = await mapConcurrent(batch, Math.min(4, systemResourcesService.getIoConcurrency()), async (files) => {
					try {
						const summary = await storage.saveLibraryMedia(group.library, files, {
							policy: { noOverwrite, backupExisting: !noOverwrite },
							skipArtwork: true,
							ensureDirectories: true,
						});

						return { summary, failed: false };
					} catch (error) {
						sidecarRebuildLog.logger.warn("Sidecar rebuild failed for one title", {
							metadataId: files[0]?.metadataId,
							error: errorMessage(error),
						});

						return { summary: { written: 0, skipped: 0 }, failed: true };
					}
				});
				for (const item of batchResults) {
					written += item.summary.written;
					skipped += item.summary.skipped;
					if (item.failed) failed++;
				}
			}
		}

		const result: SidecarRebuildResult = {
			titles: resolved.titleCount,
			written,
			skipped,
			failed,
			missingMediaPathCount: resolved.missingMediaPathCount,
			missingMediaPaths: resolved.missingMediaPaths,
		};
		if (written > 0) invalidateOrphanSidecarReport();

		recordAuditSafe(
			{
				action: "update",
				resourceType,
				resourceId: request.libraryId ?? request.metadataIds?.[0] ?? "selected",
				summary: `rebuilt sidecars: ${written} written, ${skipped} skipped, ${failed} failed`,
				before: { noOverwrite },
				after: result,
				context,
			},
			sidecarRebuildLog.logger,
		);

		return result;
	});
}

/**
 * Admin use cases for rebuilding managed NFO documents from the database. All
 * titles come from media rows in active libraries; no path is taken from the
 * request, and artwork and unrelated user files are left untouched.
 */
export const sidecarRebuildService = {
	serviceName: sidecarRebuildLog.serviceName,

	/** Counts the documents a rebuild would plan without writing anything. */
	async dryRun(request: SidecarRebuildRequest): Promise<SidecarDryRunResult> {
		return await runSafely(sidecarRebuildLog, "dryRunSidecarRebuild", async () => {
			const resolved = await resolveRebuild(request);
			const planner = new PlanningSidecarWriter();
			const storage = new SidecarMetadataStorageService(planner);
			for (const group of resolved.groups) {
				await storage.saveLibraryMedia(group.library, [...group.byTitle.values()].flat(), { skipArtwork: true });
			}

			return {
				titleCount: resolved.titleCount,
				sidecarCount: planner.paths.size,
				existingCount: await countExisting(planner.paths),
				missingMediaPathCount: resolved.missingMediaPathCount,
				missingMediaPaths: resolved.missingMediaPaths,
			};
		});
	},

	async rebuild(request: SidecarRebuildRequest, context?: AdminAuditContext): Promise<SidecarRebuildResult> {
		return await runRebuild(request, context, "sidecar_rebuild");
	},

	/** Writes the sidecars of one title on demand through the same storage path as a rebuild. */
	async saveTitle(
		request: { metadataId: string; noOverwrite?: boolean | undefined },
		context?: AdminAuditContext,
	): Promise<SidecarRebuildResult> {
		return await runRebuild({ metadataIds: [request.metadataId], noOverwrite: request.noOverwrite }, context, "sidecar");
	},
};
