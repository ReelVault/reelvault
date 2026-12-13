import { serverConfig } from "@/config/server/server.config";
import { MINUTE } from "@/config/server/server.constants";
import { systemResourcesService } from "@/config/system-resources.service";
import { librariesRepository } from "@/repositories/libraries/libraries.repository";
import { subtitlesRepository } from "@/repositories/subtitles/subtitles.repository";
import { chunk } from "@/utils/array/array.utils";
import { throwIfAborted } from "@/utils/async/cancellation.utils";
import { createLoopYielder } from "@/utils/async/event-loop.utils";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { deleteFile } from "@/utils/filesystem/file.utils";
import { getFileNameWithoutExt } from "@/utils/filesystem/path.utils";
import { scanSubtitleVttArtifacts } from "./subtitle-artifact.scanner";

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
 * Extracted `<subtitleId>.vtt` renditions are deleted together with their row;
 * a crash between the write and the database change (or a restored database)
 * can leave files with no row forever. The sweep covers the central and the
 * sidecar cache roots, and a dry run reports the same files without removing
 * them, so an administrator can review a cleanup before it runs.
 */
export async function cleanupOrphanSubtitleCaches(options: SubtitleCacheCleanupOptions = {}): Promise<SubtitleCacheCleanupResult> {
	const { dryRun = false, minAgeMs = SUBTITLE_ORPHAN_MIN_AGE_MS, signal } = options;
	throwIfAborted(signal);
	const libraryPaths = await librariesRepository.findActiveLibraryPaths();
	const files = await scanSubtitleVttArtifacts(
		serverConfig.paths.subtitles,
		libraryPaths.map((libraryPath) => libraryPath.path),
		signal,
	);
	if (files.length === 0) return { scannedCount: 0, deletedCount: 0, freedBytes: 0, orphanCandidates: [] };

	// Only a file old enough to be an orphan is looked up, and only by its own id: loading every
	// subtitle id into memory costs a stall and a resident-set spike that grow with the table.
	const now = Date.now();
	const aged = files.filter((file) => now - file.mtimeMs >= minAgeMs);
	const referencedIds = await findReferencedSubtitleIds(
		aged.map((file) => getFileNameWithoutExt(file.filePath)),
		signal,
	);
	const orphanFiles = aged.filter((file) => !referencedIds.has(getFileNameWithoutExt(file.filePath)));
	const orphanCandidates = orphanFiles.map((file) => file.filePath);
	if (dryRun) return { scannedCount: files.length, deletedCount: 0, freedBytes: 0, orphanCandidates };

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

	return { scannedCount: files.length, deletedCount, freedBytes, orphanCandidates };
}
