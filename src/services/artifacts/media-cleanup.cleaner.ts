import { dirname, join } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { subtitleSidecarDirectory, subtitleVttLocations } from "@/modules/subtitles/files/subtitle-storage.utils";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { deleteDirectory, directoryExists } from "@/utils/filesystem/directory.utils";
import { deleteFile } from "@/utils/filesystem/file.utils";
import { isSubpath } from "@/utils/filesystem/path.utils";
import { suppressWatcherPath } from "@/utils/filesystem/watcher-write-suppression.utils";

import { mediaArtifactsService } from "./media-artifacts.service";

export interface MediaCleanupPlan {
	artifactStorageKeys: readonly string[];
	subtitleFilePaths: ReadonlyArray<string | null | undefined>;
	subtitleIds?: readonly string[] | undefined;
	subtitleMediaFilePaths?: ReadonlyArray<{ subtitleId: string; mediaFilePath: string }> | undefined;
}

export interface MediaCleanupCounts {
	artifactStorageKeys: number;
	subtitleFilePaths: number;
	subtitleIds: number;
}

interface CleanupPaths {
	artifacts: string[];
	subtitles: string[];
	derivedSubtitles: string[];
}

/** Resolves the plan to bounded, safe paths once, so the count and the delete agree. */
function cleanupPaths(plan: MediaCleanupPlan): CleanupPaths {
	const subtitlesRoot = serverConfig.paths.subtitles;
	const derivedSubtitles = new Set((plan.subtitleIds ?? []).map((id) => join(subtitlesRoot, `${id}.vtt`)));
	for (const reference of plan.subtitleMediaFilePaths ?? []) {
		for (const location of subtitleVttLocations(subtitlesRoot, reference.mediaFilePath, reference.subtitleId)) {
			if (isSubpath(location.path, location.root)) derivedSubtitles.add(location.path);
		}
	}

	return {
		artifacts: plan.artifactStorageKeys.map((storageKey) => mediaArtifactsService.resolvePath(storageKey)),
		subtitles: plan.subtitleFilePaths.filter((filePath): filePath is string => Boolean(filePath && isSubpath(filePath, subtitlesRoot))),
		derivedSubtitles: [...derivedSubtitles],
	};
}

function subtitleIdsIn(plan: MediaCleanupPlan): Set<string> {
	const ids = new Set(plan.subtitleIds ?? []);
	for (const reference of plan.subtitleMediaFilePaths ?? []) ids.add(reference.subtitleId);

	return ids;
}

/**
 * A sidecar subtitle folder belongs to the directory holding the videos, so it
 * is only garbage once no media file row is left there. The folder also holds
 * the adoption manifest, which is why removing the renditions alone left it
 * behind. A folder shared with a file that is still registered stays.
 */
async function removeUnusedSidecarDirectories(plan: MediaCleanupPlan): Promise<void> {
	const directories = new Set((plan.subtitleMediaFilePaths ?? []).map((reference) => subtitleSidecarDirectory(reference.mediaFilePath)));
	// Folders are independent: a bounded fan-out keeps one slow mount from stalling the rest.
	await mapConcurrent([...directories], serverConfig.application.cleanupConcurrency, async (directory) => {
		if (!(await directoryExists(directory))) return;
		if (await mediaRepository.hasMediaFileInDirectory(dirname(directory))) return;
		suppressWatcherPath(directory);
		await deleteDirectory(directory, { allowVideo: true });
	});
}

/**
 * Deletes artifact blobs, subtitle source files and every cached rendition after
 * a metadata/media-file/library delete. Subtitle paths outside the managed
 * directories are ignored; I/O fan-out is bounded by the configured budget.
 */
export async function runMediaCleanup(plan: MediaCleanupPlan): Promise<MediaCleanupCounts> {
	const paths = cleanupPaths(plan);
	// awaits: sequential — the rendition files are deleted before their folder is removed
	await mapConcurrent(
		[...paths.artifacts, ...paths.subtitles, ...paths.derivedSubtitles],
		serverConfig.application.cleanupConcurrency,
		async (path) => {
			await deleteFile(path);
		},
	);
	await removeUnusedSidecarDirectories(plan);

	if (plan.artifactStorageKeys.length > 0) {
		// The media-artifacts service caches per-owner byte totals for quota/budget
		// checks; files deleted straight off disk would otherwise keep counting.
		await mediaArtifactsService.invalidateByteTotals();
	}

	return {
		artifactStorageKeys: paths.artifacts.length,
		subtitleFilePaths: paths.subtitles.length,
		subtitleIds: subtitleIdsIn(plan).size,
	};
}

/**
 * Streaming variant for callers that collect a cleanup plan page by page (a
 * library delete, a worker sweep): each page is consumed and deleted before the
 * iterator is asked for the next one, so only one page's paths are in memory.
 */
export async function runMediaCleanupChunked(
	pages: AsyncIterable<MediaCleanupPlan>,
	options?: { onPageComplete?: (page: MediaCleanupPlan) => void | Promise<void> },
): Promise<MediaCleanupCounts> {
	const counts: MediaCleanupCounts = { artifactStorageKeys: 0, subtitleFilePaths: 0, subtitleIds: 0 };
	for await (const page of pages) {
		const pageCounts = await runMediaCleanup(page);
		counts.artifactStorageKeys += pageCounts.artifactStorageKeys;
		counts.subtitleFilePaths += pageCounts.subtitleFilePaths;
		counts.subtitleIds += pageCounts.subtitleIds;
		await options?.onPageComplete?.(page);
	}

	return counts;
}
