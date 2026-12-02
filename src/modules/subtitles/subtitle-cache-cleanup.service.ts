import { serverConfig } from "@/config/server/server.config";
import { MINUTE } from "@/config/server/server.constants";
import { librariesRepository } from "@/repositories/libraries.repository";
import { subtitlesRepository } from "@/repositories/subtitles.repository";
import { throwIfAborted } from "@/utils/cancellation.utils";
import { deleteFile } from "@/utils/file.utils";
import { getFileNameWithoutExt } from "@/utils/path.utils";
import { scanSubtitleVttArtifacts } from "./subtitle-artifact.scanner";

/** An extraction that is still running while the sweep walks the directory is younger than this. */
export const SUBTITLE_ORPHAN_MIN_AGE_MS = 10 * MINUTE;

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

	const subtitleIds = await subtitlesRepository.findAllIds();
	const now = Date.now();
	const orphanCandidates: string[] = [];
	let deletedCount = 0;
	let freedBytes = 0;
	for (const file of files) {
		throwIfAborted(signal);
		const subtitleId = getFileNameWithoutExt(file.filePath);
		if (subtitleIds.has(subtitleId)) continue;
		if (now - file.mtimeMs < minAgeMs) continue;

		orphanCandidates.push(file.filePath);
		if (dryRun) continue;
		if (await deleteFile(file.filePath)) {
			deletedCount++;
			freedBytes += file.size;
		}
	}

	return { scannedCount: files.length, deletedCount, freedBytes, orphanCandidates };
}
