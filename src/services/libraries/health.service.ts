import type { LibraryHealth, LibraryHealthResponse, LibraryPathHealth } from "@reelvault/sdk/common";
import { systemResourcesService } from "@/config/system-resources.service";
import { librariesRepository } from "@/repositories/libraries/libraries.repository";
import { workerOperationRepository } from "@/repositories/workers/worker-operation/worker-operation.repository";
import { librariesLog } from "@/services/libraries/libraries.logger";
import { libraryWatcherService } from "@/services/libraries/watching/library-watcher.service";
import { toMap } from "@/utils/array/array.utils";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";
import { describePath } from "./libraries.utils";

/** Most libraries one health report covers; the admin libraries page lists libraries on one page anyway. */
const MAX_HEALTH_LIBRARIES = 200;

type UnwatchableCode = "library.path_missing" | "library.watcher_error" | "library.watch_failed";

/**
 * The watcher's failure reason as a stable code. The reason keeps the exception text for the server log, so the text
 * itself is never returned to a client.
 */
function unwatchableCodeOf(reason: string): UnwatchableCode {
	if (reason === "path_missing") return "library.path_missing";
	if (reason.startsWith("watcher_error")) return "library.watcher_error";

	return "library.watch_failed";
}

/** Every library's paths as they are now: whether each exists, whether the watcher covers it, and when the library was last scanned. */
export async function getLibraryHealth(): Promise<LibraryHealthResponse> {
	return await runSafely(librariesLog, "getHealth", async () => {
		const { data: libraries } = await librariesRepository.findPage({ limit: MAX_HEALTH_LIBRARIES });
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
			const paths: LibraryPathHealth[] = [];
			for (const libraryPath of library.paths) {
				const stat = statsByPathId.get(libraryPath.id);
				const failure = unwatchable.get(libraryPath.id);
				let failureMeta: { unwatchableCode?: UnwatchableCode; unwatchableSince?: string } = {};
				if (failure) {
					failureMeta = {
						unwatchableCode: unwatchableCodeOf(failure.reason),
						unwatchableSince: new Date(failure.since).toISOString(),
					};
				}
				paths.push({
					pathId: libraryPath.id,
					path: libraryPath.path,
					exists: stat?.exists ?? false,
					isDirectory: stat?.isDirectory ?? false,
					watchStatus: failure ? "unwatchable" : "watching",
					...failureMeta,
				});
			}

			data.push({ libraryId: library.id, lastScanAt: lastScans.get(library.id)?.toISOString() ?? null, paths });
		}

		return { data };
	});
}
