import { join } from "node:path";
import { serverConfig } from "@/config/server/server.config";
import { deleteFile } from "@/utils/file.utils";
import { isSubpath } from "@/utils/path.utils";
import { mapConcurrent } from "@/utils/promise.utils";
import { mediaArtifactsService } from "./media-artifacts.service";

export interface MediaCleanupPlan {
	artifactStorageKeys: readonly string[];
	subtitleFilePaths: ReadonlyArray<string | null | undefined>;
	subtitleIds?: readonly string[] | undefined;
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
	return {
		artifacts: plan.artifactStorageKeys.map((storageKey) => join(serverConfig.paths.artifacts, storageKey)),
		subtitles: plan.subtitleFilePaths.filter((filePath): filePath is string =>
			Boolean(filePath && isSubpath(filePath, serverConfig.paths.subtitles)),
		),
		derivedSubtitles: (plan.subtitleIds ?? []).map((id) => join(serverConfig.paths.subtitles, `${id}.vtt`)),
	};
}

/**
 * Deletes artifact blobs, subtitle files and derived `<id>.vtt` paths after a
 * metadata/media-file/library delete. Subtitle paths outside the managed
 * directory are ignored; I/O fan-out is bounded by the configured budget.
 */
export async function runMediaCleanup(plan: MediaCleanupPlan): Promise<MediaCleanupCounts> {
	const paths = cleanupPaths(plan);
	await mapConcurrent(
		[...paths.artifacts, ...paths.subtitles, ...paths.derivedSubtitles],
		serverConfig.application.cleanupConcurrency,
		async (path) => {
			await deleteFile(path);
		},
	);

	if (plan.artifactStorageKeys.length > 0) {
		// The media-artifacts service caches per-owner byte totals for quota/budget
		// checks; files deleted straight off disk would otherwise keep counting.
		mediaArtifactsService.invalidateByteTotals();
	}

	return {
		artifactStorageKeys: paths.artifacts.length,
		subtitleFilePaths: paths.subtitles.length,
		subtitleIds: paths.derivedSubtitles.length,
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
