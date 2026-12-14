import { join, resolve } from "node:path";
import { serverConfig } from "@/config/server/server.config";
import { MINUTE } from "@/config/server/server.constants";
import { systemResourcesService } from "@/config/system-resources.service";
import { librariesRepository } from "@/repositories/libraries/libraries.repository";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { subtitlesRepository } from "@/repositories/subtitles/subtitles.repository";
import { chunk } from "@/utils/array/array.utils";
import { throwIfAborted } from "@/utils/async/cancellation.utils";
import { createLoopYielder } from "@/utils/async/event-loop.utils";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { deleteFile } from "@/utils/filesystem/file.utils";
import { getFileNameWithoutExt, isSubpath } from "@/utils/filesystem/path.utils";
import { scanSubtitleTemporaryArtifacts, scanSubtitleVttArtifacts } from "./subtitle-artifact.scanner";
import { SUBTITLE_SIDECAR_DIR, subtitleSidecarDirectory } from "./subtitle-storage.utils";

/** An extraction that is still running while the sweep walks the directory is younger than this. */
export const SUBTITLE_ORPHAN_MIN_AGE_MS = 10 * MINUTE;

/**
 * Ids per existence lookup. Measured against a 400,000-row subtitles table: one 2,000-id query
 * blocks ~5.7 ms; 250-id queries block ~0.5-1.4 ms (the first batch is the dearest).
 */
const SUBTITLE_LOOKUP_BATCH_SIZE = 250;

/** Work between hand-backs across lookup batches (the retention prune's slice): a dear batch yields after itself, cheap batches accumulate to the slice. */
const SUBTITLE_SLICE_MS = 2;

export interface SubtitleCacheCleanupOptions {
	readonly dryRun?: boolean | undefined;
	readonly minAgeMs?: number | undefined;
	readonly signal?: AbortSignal | undefined;
}

export interface SubtitleCacheCleanupResult {
	readonly scannedCount: number;
	readonly deletedCount: number;
	readonly freedBytes: number;
	/** Every file the sweep considers orphaned, including the ones a dry run leaves in place. */
	readonly orphanCandidates: string[];
}

/** Which of `subtitleIds` still have a row, looked up in id batches with the loop handed back between them. */
async function findReferencedSubtitleIds(subtitleIds: readonly string[], signal: AbortSignal | undefined): Promise<Set<string>> {
	const referenced = new Set<string>();
	// Hand the loop back once a slice of batches has run: a per-batch 1 ms wait would
	// dominate a small sweep, while the slice bounds the stall to about one batch past 2 ms.
	const yieldLoop = createLoopYielder(SUBTITLE_SLICE_MS);
	for (const batch of chunk([...subtitleIds], SUBTITLE_LOOKUP_BATCH_SIZE)) {
		throwIfAborted(signal);
		for (const id of await subtitlesRepository.findExistingIds(batch)) referenced.add(id);
		await yieldLoop();
	}

	return referenced;
}

/**
 * Every sidecar cache folder the orphan sweep and the pre-extraction budget
 * must count: the folder at each active library root, plus the folder beside
 * every indexed media file under an active path — a video in a subfolder
 * keeps its renditions there, not at the library root. Media rows stream
 * page by page, so a large library never materializes as one list.
 */
export async function findSubtitleSidecarDirectories(signal?: AbortSignal): Promise<string[]> {
	const libraryPaths = await librariesRepository.findActiveLibraryPaths();
	const directories = new Set<string>();
	for (const { path } of libraryPaths) {
		directories.add(join(resolve(path), SUBTITLE_SIDECAR_DIR));
	}
	if (libraryPaths.length === 0) return [...directories];

	const activePaths = libraryPaths.map(({ path }) => path);
	await mediaRepository.scanAllStoragePaths((rows) => {
		throwIfAborted(signal);
		for (const row of rows) {
			if (!activePaths.some((path) => isSubpath(row.filePath, path))) continue;

			directories.add(subtitleSidecarDirectory(row.filePath));
		}
	});

	return [...directories];
}

/**
 * Extracted `<subtitleId>.vtt` renditions are deleted together with their row;
 * a crash between the write and the database change (or a restored database)
 * can leave files with no row forever. An abandoned copy or extraction also
 * leaves its unpublished `<subtitleId>.vtt.<uuid>.tmp` sibling behind when its
 * cleanup fails or the process dies between the copy and the rename — as does
 * an interrupted manifest write with its `manifest.json.<uuid>.tmp` sibling;
 * no rendition or manifest ever lives at those paths, so past the grace period
 * every such temp is an orphan whatever its subtitle id. The sweep covers the central and the
 * sidecar cache roots, and a dry run reports the same files without removing
 * them, so an administrator can review a cleanup before it runs.
 */
export async function cleanupOrphanSubtitleCaches(options: SubtitleCacheCleanupOptions = {}): Promise<SubtitleCacheCleanupResult> {
	const { dryRun = false, minAgeMs = SUBTITLE_ORPHAN_MIN_AGE_MS, signal } = options;
	throwIfAborted(signal);
	const sidecarDirectories = await findSubtitleSidecarDirectories(signal);
	const [renditions, temporaryFiles] = await Promise.all([
		scanSubtitleVttArtifacts(serverConfig.paths.subtitles, sidecarDirectories, signal),
		scanSubtitleTemporaryArtifacts(serverConfig.paths.subtitles, sidecarDirectories, signal),
	]);
	const scannedCount = renditions.length + temporaryFiles.length;
	if (scannedCount === 0) return { scannedCount: 0, deletedCount: 0, freedBytes: 0, orphanCandidates: [] };

	// Only a file old enough to be an orphan is looked up, and only by its own id: loading every
	// subtitle id into memory costs a stall and a resident-set spike that grow with the table.
	const now = Date.now();
	const agedRenditions = renditions.filter((file) => now - file.mtimeMs >= minAgeMs);
	const referencedIds = await findReferencedSubtitleIds(
		agedRenditions.map((file) => getFileNameWithoutExt(file.filePath)),
		signal,
	);
	const orphanRenditions = agedRenditions.filter((file) => !referencedIds.has(getFileNameWithoutExt(file.filePath)));
	const agedTemporaries = temporaryFiles.filter((file) => now - file.mtimeMs >= minAgeMs);
	const orphanFiles = [...orphanRenditions, ...agedTemporaries];
	const orphanCandidates = orphanFiles.map((file) => file.filePath);
	if (dryRun) return { scannedCount, deletedCount: 0, freedBytes: 0, orphanCandidates };

	throwIfAborted(signal);
	const removed = await mapConcurrent(
		orphanFiles,
		systemResourcesService.getIoConcurrency(),
		async (file) => ((await deleteFile(file.filePath)) ? file : null),
		signal,
	);
	let deletedCount = 0;
	let freedBytes = 0;
	for (const file of removed) {
		if (file !== null) {
			deletedCount++;
			freedBytes += file.size;
		}
	}

	return { scannedCount, deletedCount, freedBytes, orphanCandidates };
}
