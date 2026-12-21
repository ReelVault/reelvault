import { rm, rmdir, unlink } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";

import type { Logger } from "@reelvault/sdk";
import { file } from "bun";

import { serverConfig } from "@/config/server/server.config";
import type { DownloadQuality } from "@/integrations/drizzle-orm/constants/downloads.constants";
import { type DownloadRow, type DownloadSourcePath, downloadsRepository } from "@/repositories/downloads/downloads.repository";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { unitOfWorkRepository } from "@/repositories/shared/unit-of-work.repository";
import { PromiseTimeoutError } from "@/utils/async/promise.utils";
import { DomainError, errorMessage, isMissingFile } from "@/utils/errors/domain.errors";
import { getFileStats, isRegularFile, statWithTimeout } from "@/utils/filesystem/file.utils";
import { isSubpath, resolveWithin } from "@/utils/filesystem/path.utils";

import {
	DOWNLOAD_BY_PATH_DIRECTORY,
	downloadDirectoryForPath,
	type DownloadManifest,
	downloadManifestMatchesSource,
	readDownloadManifest,
} from "./download-storage.utils";

const FILE_EXTENSION_REGEX = /\.[^.]+$/;
const ILLEGAL_FILENAME_CHARS_REGEX = /["\\/:*?<>|]+/g;

function confinedDownloadPath(root: string, candidate: string): string | undefined {
	return resolveWithin(root, candidate);
}

/** The file name of a download's MP4: the source name without its extension or illegal characters, plus the quality. */
export function downloadFileName(sourceFileName: string, quality: string): string {
	const baseName =
		sourceFileName.replace(FILE_EXTENSION_REGEX, "").replaceAll(ILLEGAL_FILENAME_CHARS_REGEX, "_").slice(0, 120) || "download";

	return `${baseName}.${quality === "original" ? "mp4" : `${quality}.mp4`}`;
}

function invalidDownloadPath(): DomainError {
	return new DomainError("validation", "Download path escapes the downloads directory", { code: "validation.invalid_request" });
}

/** The MP4 of a download inside its directory. */
export function downloadFilePath(downloadId: string, fileName: string): string {
	const path = confinedDownloadPath(serverConfig.paths.downloads, join(downloadId, fileName));
	if (!path) throw invalidDownloadPath();

	return path;
}

/**
 * Where a finished artifact lives. Legacy rows keep their id-named folder;
 * new ones are found from the source path and quality recorded in the row.
 */
export async function findDownloadFilePath(
	row: Pick<DownloadRow, "id" | "mediaFileId" | "quality" | "fileName">,
	/** The row's source, already resolved by a bulk caller; resolved here when absent. */
	source?: DownloadSourcePath,
): Promise<string | undefined> {
	if (!row.fileName) return undefined;

	const legacy = confinedDownloadPath(serverConfig.paths.downloads, join(row.id, row.fileName));
	if (legacy && (await file(legacy).exists())) return legacy;

	const resolved = source ?? (await mediaRepository.findPathsByIds([row.mediaFileId])).get(row.mediaFileId);
	if (!resolved?.filePath) return undefined;
	const sourcePath = resolved.filePath;

	const byPath = confinedDownloadPath(downloadDirectoryForPath(sourcePath, row.quality), row.fileName);
	if (byPath && (await file(byPath).exists())) return byPath;

	return undefined;
}

/** Completed download as a file handle — never exposes the storage path. */
export async function resolveDownloadFile(row: DownloadRow | null | undefined): Promise<{ fileName: string; blob: Blob } | null> {
	if (row?.status !== "completed" || !row.fileName) return null;

	const path = await findDownloadFilePath(row);
	if (!path) return null;

	return { fileName: row.fileName, blob: file(path) };
}

/**
 * The shared-artifact reads prepare performs before its write lock: the directory manifest and
 * the source stat. Neither is part of the last-owner-delete race, so neither may extend the
 * lock; the stored source identity rides the media read prepare already made.
 */
export async function loadSharedDownloadInputs(
	source: { readonly filePath: string; readonly size: number | null; readonly sourceMtimeMs: number | null },
	quality: DownloadQuality,
) {
	const directory = downloadDirectoryForPath(source.filePath, quality);
	const [manifest, sourceStats] = await Promise.all([readDownloadManifest(directory), getFileStats(source.filePath)]);

	return { storedSource: { size: source.size, sourceMtimeMs: source.sourceMtimeMs }, manifest, sourceStats };
}

/**
 * A completed row this profile can reuse instead of transcoding the same source and quality again.
 * Reuse is only instant when the source still matches the manifest the artifact was built from —
 * by the library row and by the file itself — so a source replaced in place is transcoded fresh
 * instead of silently inheriting the old rip. A stale artifact is left on disk: completed rows
 * still reference it, and a fresh run removes a final-path file only when none serves it (its
 * rename overwrites it otherwise, and a failed fresh run leaves the referenced artifact intact).
 * Prepare calls this inside its transaction, whose write lock the last-owner delete below also
 * takes, so the artifact cannot be removed between the file check and the completed-row insert.
 * The manifest, the source stat and the stored source size/mtime arrive pre-read by the caller
 * (before the transaction): none of them is part of the delete race, and the in-transaction
 * `isRegularFile` below is the final guard — an artifact removed after the pre-read still fails
 * it and queues a fresh download instead of completing over a removed file.
 */
export async function insertSharedCompletedDownload(params: {
	profileId: string;
	mediaFileId: string;
	sourceFilePath: string;
	/** The resolved source's episode id (null for a movie file): the same-source predicate's other half. */
	sourceEpisodeId: string | null;
	quality: DownloadQuality;
	/** Profile quota in bytes (0 disables it); the shared artifact's real size must fit it before the row is created. */
	maxBytes: number;
	maxPending: number;
	/** The stored source identity from the caller's media read (prepare already refused a missing media file); a null side skips that comparison. */
	storedSource: { readonly size: number | null; readonly sourceMtimeMs: number | null };
	/** The artifact directory's manifest, read by the caller before the transaction. */
	manifest: DownloadManifest | undefined;
	/** The source file's stat, read by the caller before the transaction; null when the file cannot be stat'ed. */
	sourceStats: { readonly size: number; readonly mtimeMs: number } | null;
}): Promise<DownloadRow | null> {
	const completed = await downloadsRepository.findCompletedBySourceAndQuality(
		{ filePath: params.sourceFilePath, episodeId: params.sourceEpisodeId },
		params.quality,
	);
	if (!completed?.fileName) return null;

	const directory = downloadDirectoryForPath(params.sourceFilePath, params.quality);
	const artifactPath = confinedDownloadPath(directory, completed.fileName);
	if (!(artifactPath && (await isRegularFile(artifactPath)))) return null;

	if (!params.manifest || params.manifest.fileName !== completed.fileName) return null;

	const matchesStoredSource = downloadManifestMatchesSource(params.manifest, params.storedSource);
	const matchesCurrentFile =
		!params.sourceStats ||
		downloadManifestMatchesSource(params.manifest, { size: params.sourceStats.size, sourceMtimeMs: params.sourceStats.mtimeMs });
	if (!(matchesStoredSource && matchesCurrentFile)) return null;

	return await downloadsRepository.insertWithinQuota(
		{
			profileId: params.profileId,
			mediaFileId: params.mediaFileId,
			quality: params.quality,
			status: "completed",
			progressPercent: 100,
			sizeBytes: completed.sizeBytes,
			fileName: completed.fileName,
		},
		{ maxBytes: params.maxBytes, maxPending: params.maxPending },
	);
}

/**
 * The working name of one run's output: deterministic per download (so a crash
 * leftover is found and removed by the next run, reconciliation and failure
 * cleanup) and still `.mp4`-suffixed, so ffmpeg picks the same muxer it would
 * pick for the final name. The finished file is renamed onto the final path.
 */
export function downloadPartialFileName(fileName: string, downloadId: string): string {
	return `${fileName}.${downloadId}.part.mp4`;
}

async function findDownloadPartialPath(
	row: Pick<DownloadRow, "id" | "mediaFileId" | "quality" | "fileName">,
	source?: DownloadSourcePath,
): Promise<string | undefined> {
	if (!row.fileName) return undefined;

	const resolved = source ?? (await mediaRepository.findPathsByIds([row.mediaFileId])).get(row.mediaFileId);
	if (!resolved?.filePath) return undefined;

	return confinedDownloadPath(downloadDirectoryForPath(resolved.filePath, row.quality), downloadPartialFileName(row.fileName, row.id));
}

/** Removes one download's working output. A partial belongs to its download alone, so no shared-artifact check applies. */
async function deleteDownloadPartial(
	row: Pick<DownloadRow, "id" | "mediaFileId" | "quality" | "fileName">,
	source?: DownloadSourcePath,
): Promise<void> {
	const path = await findDownloadPartialPath(row, source);
	if (path) await deleteDownloadOutput(path);
}

/** Deletes every download of the given profiles, cancelling in-flight ffmpeg runs first. */
export async function deleteDownloadsForProfiles(
	killInFlight: (downloadId: string) => void,
	logger: Pick<Logger, "warn">,
	profileIds: readonly string[],
): Promise<void> {
	for (const profileId of profileIds) {
		for (;;) {
			const rows = await downloadsRepository.findByProfile(profileId, 200);
			if (rows.length === 0) break;
			let progressed = false;
			for (const row of rows) {
				killInFlight(row.id);
				try {
					// awaits: sequential — the file is removed before its row, so a failed removal keeps the row to retry
					await deleteDownloadFile(row);
					await downloadsRepository.delete(row.id);
					progressed = true;
				} catch (error) {
					logger.warn("Could not remove a deleted profile's download", { downloadId: row.id, error: errorMessage(error) });
				}
			}
			if (!progressed || rows.length < 200) break;
		}
	}
}

export async function deleteDownloadFile(
	row: Pick<DownloadRow, "id" | "mediaFileId" | "quality" | "fileName">,
	/** The row's source, prefetched by a bulk caller (the retention sweep) so the page reads it once, not per row. */
	source?: DownloadSourcePath,
): Promise<void> {
	// awaits: sequential — the working output goes before the final one is resolved and removed
	await deleteDownloadPartial(row, source);

	// The final artifact's path resolution, reference check and removal run under the write
	// lock a share's prepare transaction holds, so a completed row inserted by a racing share
	// is seen here (and keeps its file) instead of pointing at a file just removed.
	await unitOfWorkRepository.runWrite(async () => {
		const path = await findDownloadFilePath(row, source);
		if (!path) return;

		// A legacy id-named folder belongs to this row alone. A path-keyed artifact is
		// shared by every completed row for the same file and quality, so the last
		// reference removes it, not the first one to be deleted or cancelled.
		const legacyPath = downloadFilePath(row.id, row.fileName ?? "");
		if (path !== legacyPath) {
			let hasOtherCompleted: boolean;
			if (source) {
				hasOtherCompleted = await downloadsRepository.hasOtherCompletedBySourceAndQuality(source, row.quality, row.id);
			} else {
				hasOtherCompleted = await downloadsRepository.hasOtherCompletedByMediaAndQuality(row.mediaFileId, row.quality, row.id);
			}
			if (hasOtherCompleted) return;
		}

		await deleteDownloadOutput(path);
	});
}

/** A run's own cleanup must leave an artifact another completed row still serves. */
export async function deleteDownloadOutputIfUnreferenced(params: {
	downloadId: string;
	mediaFileId: string;
	quality: DownloadQuality;
	outputPath: string;
}): Promise<void> {
	// The presence probe reads before the write lock is taken, so the common fresh run
	// (nothing at the final path) returns on one bounded stat instead of paying the lock plus the reference
	// reads to delete nothing. Only ENOENT is absent: a directory, or a stat that fails any other way, takes
	// the locked path below exactly as before, so its outcome is unchanged. No caller expects a side effect
	// when the file is absent — the reference check is a pure read and the removal is the only write.
	try {
		await statWithTimeout(params.outputPath);
	} catch (error) {
		if (isMissingFile(error)) return;
		if (error instanceof PromiseTimeoutError) throw error;
		if (error instanceof DomainError && error.code === "storage.unavailable") throw error;
	}

	// The reference check and the removal share the write lock with a racing share's insert.
	await unitOfWorkRepository.runWrite(async () => {
		if (await downloadsRepository.hasOtherCompletedByMediaAndQuality(params.mediaFileId, params.quality, params.downloadId)) return;

		await deleteDownloadOutput(params.outputPath);
	});
}

/**
 * Removes the empty directories a deleted download output leaves behind,
 * bottom-up: the file's own directory first, then each ancestor, stopping at
 * the first directory that still holds something, at the by-path root, and at
 * the downloads root itself. A path outside the downloads tree is never
 * touched — only the download-owned tree is pruned.
 */
export async function pruneEmptyDownloadAncestors(path: string): Promise<void> {
	const root = resolve(serverConfig.paths.downloads);
	const byPathRoot = join(root, DOWNLOAD_BY_PATH_DIRECTORY);
	let current = dirname(resolve(path));
	while (current !== root && current !== byPathRoot && current.startsWith(root + sep)) {
		try {
			await rmdir(current);
		} catch (error) {
			// Already gone (a removed orphan tree): the ancestors above it may
			// have emptied all the same, so the walk continues. Anything else
			// means the directory still holds entries — its ancestors do too.
			if (!isMissingFile(error)) return;
		}
		current = dirname(current);
	}
}

/**
 * Deletes a download output under `serverConfig.paths.downloads`. `deleteFile`
 * refuses every video extension (library protection), which would orphan every
 * .mp4 here — downloads own this directory, so the removal bypasses that guard on purpose.
 * The unlink itself proves a file was there, so only a successful unlink prunes the
 * empty parent directories behind it; an absent path (fresh run, or a racing deleter
 * that won) is ENOENT and prunes nothing, exactly as the old existence check did.
 */
export async function deleteDownloadOutput(path: string): Promise<void> {
	if (!isSubpath(resolve(path), resolve(serverConfig.paths.downloads))) throw invalidDownloadPath();
	try {
		await unlink(path);
	} catch (error) {
		if (isMissingFile(error)) return;

		// Not a file (a directory at the output path) or another unlink refusal: keep the
		// previous rm outcome — rm without recursive throws ERR_FS_EISDIR for a directory
		// and leaves it and its contents untouched, with no prune.
		await rm(path, { force: true });

		return;
	}

	await pruneEmptyDownloadAncestors(path);
}
