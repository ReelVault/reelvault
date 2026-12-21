import type { LibraryHealth, LibraryHealthResponse, LibraryPathHealth } from "@reelvault/sdk/common";

import { systemResourcesService } from "@/config/system-resources.service";
import { librariesRepository } from "@/repositories/libraries/libraries.repository";
import { workerOperationRepository } from "@/repositories/workers/worker-operation/worker-operation.repository";
import { librariesLog } from "@/services/libraries/libraries.logger";
import { libraryWatcherService } from "@/services/libraries/watching/library-watcher.service";
import type { WatcherFailureInfo } from "@/services/libraries/watching/state.types";
import { toMap } from "@/utils/array/array.utils";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";

import { describePath } from "./libraries.utils";

/** Most libraries one health report covers; the admin libraries page lists libraries on one page anyway. */
const MAX_HEALTH_LIBRARIES = 200;

type UnwatchableCode = "library.path_missing" | "library.watcher_error" | "library.watch_failed";

/** One stored path row, as the detail relations load it. */
type LibraryPaths = Awaited<ReturnType<typeof librariesRepository.findLibraryPaths>>;

/**
 * The stored path rows of one library, for a detail request that answers both the paths and the
 * health fragment: the one read feeds the health check and the detail relations.
 */
export async function getLibraryHealthPaths(libraryId: string): Promise<LibraryPaths> {
	return await librariesRepository.findLibraryPaths(libraryId);
}

/**
 * The watcher's failure reason as a stable code. The reason keeps the exception text for the server log, so the text
 * itself is never returned to a client.
 */
function unwatchableCodeOf(reason: string): UnwatchableCode {
	if (reason === "path_missing") return "library.path_missing";
	if (reason.startsWith("watcher_error")) return "library.watcher_error";

	return "library.watch_failed";
}

/** One path's health entry: existence from its stat, watch coverage from the watcher's failure record. */
function toPathHealth(
	libraryPath: { id: string; path: string },
	stat: { exists: boolean; isDirectory: boolean } | undefined,
	failure: WatcherFailureInfo | undefined,
): LibraryPathHealth {
	let failureMeta: { unwatchableCode?: UnwatchableCode; unwatchableSince?: string } = {};
	if (failure) {
		failureMeta = {
			unwatchableCode: unwatchableCodeOf(failure.reason),
			unwatchableSince: new Date(failure.since).toISOString(),
		};
	}

	return {
		pathId: libraryPath.id,
		path: libraryPath.path,
		exists: stat?.exists ?? false,
		isDirectory: stat?.isDirectory ?? false,
		watchStatus: failure ? "unwatchable" : "watching",
		...failureMeta,
	};
}

/** Every library's paths as they are now: whether each exists, whether the watcher covers it, and when the library was last scanned. */
export async function getLibraryHealth(): Promise<LibraryHealthResponse> {
	return await runSafely(librariesLog, "getHealth", async () => {
		// Only the paths are read below (each one is stat-ed here); the stats aggregate would be
		// another full media-file scan (cold, or a per-path prefix scan per library path) whose
		// result no health entry carries. Keep the paths, skip the stats.
		const { data: libraries } = await librariesRepository.findPage({ limit: MAX_HEALTH_LIBRARIES }, { skipStats: true });
		const unwatchable = toMap(libraryWatcherService.getUnwatchablePaths(), (failure) => failure.pathId);
		const lastScans = await workerOperationRepository.findLatestLibraryScanTimes(libraries.map((library) => library.id));

		// The path stats are independent, so they run side by side: a server with
		// many library paths stat-ed them one after another, and a stat on a NAS
		// can take a while.
		const allPaths = libraries.flatMap((library) => library.paths.map((libraryPath) => ({ libraryId: library.id, libraryPath })));
		const pathStats = await mapConcurrent(allPaths, systemResourcesService.getIoConcurrency(), async (entry) => ({
			...entry,
			...(await describePath(entry.libraryPath.path)),
		}));
		const statsByPathId = toMap(pathStats, (entry) => entry.libraryPath.id);

		const data: LibraryHealth[] = [];
		for (const library of libraries) {
			const paths = library.paths.map((libraryPath) =>
				toPathHealth(libraryPath, statsByPathId.get(libraryPath.id), unwatchable.get(libraryPath.id)),
			);

			data.push({ libraryId: library.id, lastScanAt: lastScans.get(library.id)?.toISOString() ?? null, paths });
		}

		return { data };
	});
}

/**
 * One library's path health, for a detail read that keeps only its own entry: its own paths get
 * stat-ed and its own last scan is read — no other library's paths are touched.
 * `paths` is an already-started path read ({@link getLibraryHealthPaths}) a detail request shares
 * with its own relations; absent, this reads the paths itself.
 * Undefined when the library does not exist (and no path read was supplied).
 */
export async function getLibraryHealthForLibrary(
	libraryId: string,
	paths?: Promise<LibraryPaths | undefined>,
): Promise<LibraryHealth | undefined> {
	return await runSafely(librariesLog, "getHealthForLibrary", async () => {
		// What the check reads from a path row, whichever of the two reads supplied it.
		let libraryPaths: Array<{ id: string; path: string }> | undefined;
		if (paths === undefined) {
			libraryPaths = await librariesRepository.findHealthPaths(libraryId);
		} else {
			libraryPaths = await paths;
		}
		if (!libraryPaths) return;

		const unwatchable = toMap(libraryWatcherService.getUnwatchablePaths(), (failure) => failure.pathId);
		const [lastScans, pathStats] = await Promise.all([
			workerOperationRepository.findLatestLibraryScanTimes([libraryId]),
			mapConcurrent(libraryPaths, systemResourcesService.getIoConcurrency(), async (libraryPath) => ({
				libraryPath,
				...(await describePath(libraryPath.path)),
			})),
		]);
		const statsByPathId = toMap(pathStats, (entry) => entry.libraryPath.id);

		return {
			libraryId,
			lastScanAt: lastScans.get(libraryId)?.toISOString() ?? null,
			paths: libraryPaths.map((libraryPath) =>
				toPathHealth(libraryPath, statsByPathId.get(libraryPath.id), unwatchable.get(libraryPath.id)),
			),
		};
	});
}
