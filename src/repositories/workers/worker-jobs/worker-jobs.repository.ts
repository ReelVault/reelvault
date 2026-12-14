import type { WorkerItemStats } from "@/repositories/workers/worker-jobs.types";
import { MemoryCache } from "@/utils/cache/memory.cache";
import {
	cancelAllPending,
	cancelAllRunning,
	cancelPending,
	cancelPendingByOperation,
	cancelRunning,
	countCancelledByOperation,
	findActiveOperations,
	findByOperation,
	findCancelledByOperation,
	findPendingByOperation,
	findRunningByOperation,
} from "./cancellation.writer";
import {
	claimNextBatch,
	claimNextBatchMany,
	complete,
	fail,
	postponePending,
	recoverOrphanedRunning,
	releaseClaimed,
	requeueRunning,
	retry,
	updateProgress,
} from "./claims.writer";
import {
	enqueue,
	enqueueMany,
	findActiveByDedupeKey,
	findActiveByWorkerAndDedupeKeys,
	findItem,
	findPendingWorkerIds,
	findPendingWorkerIdsAmong,
	listItems,
} from "./intake.repository";
import { countTerminalJobs, getOldestPendingCreatedAt, getStats, purgeTerminalJobs, trim, trimMany } from "./maintenance.writer";

export type { ActiveWorkerItem, WorkerItem, WorkerItemSummary } from "@/repositories/workers/worker-jobs.types";

/**
 * Facade over the worker job queue. The behavior lives in `worker-jobs/`, grouped
 * by intake, claims, cancellation and maintenance; the class keeps the singleton API.
 */
class WorkerJobRepository {
	/**
	 * Worker dashboards aggregate the whole jobs table and poll frequently; a short
	 * cache avoids re-running the GROUP BY on every poll. Counts may lag by up to
	 * the TTL, which is acceptable for a status view.
	 */
	private readonly statsCache = new MemoryCache<WorkerItemStats[]>({
		ttlMs: 5_000,
		maxSize: 1,
		name: "worker-job-stats",
	});
	private readonly oldestPendingCache = new MemoryCache<Date | null>({
		ttlMs: 5_000,
		maxSize: 1,
		name: "worker-oldest-pending",
	});

	readonly enqueue = enqueue;
	readonly enqueueMany = enqueueMany;
	readonly findItem = findItem;
	readonly findActiveByDedupeKey = findActiveByDedupeKey;
	readonly findActiveByWorkerAndDedupeKeys = findActiveByWorkerAndDedupeKeys;
	readonly listItems = listItems;
	readonly findPendingWorkerIds = findPendingWorkerIds;
	readonly findPendingWorkerIdsAmong = findPendingWorkerIdsAmong;
	readonly claimNextBatch = claimNextBatch;
	readonly claimNextBatchMany = claimNextBatchMany;
	readonly updateProgress = updateProgress;
	readonly complete = complete;
	readonly retry = retry;
	readonly fail = fail;
	readonly postponePending = postponePending;
	readonly cancelPending = cancelPending;
	readonly cancelRunning = cancelRunning;
	readonly requeueRunning = requeueRunning;
	readonly cancelPendingByOperation = cancelPendingByOperation;
	readonly findPendingByOperation = findPendingByOperation;
	readonly findRunningByOperation = findRunningByOperation;
	readonly findByOperation = findByOperation;
	readonly findActiveOperations = findActiveOperations;
	readonly findCancelledByOperation = findCancelledByOperation;
	readonly countCancelledByOperation = countCancelledByOperation;
	readonly cancelAllPending = cancelAllPending;
	readonly cancelAllRunning = cancelAllRunning;
	readonly getStats = () => getStats(this.statsCache);
	readonly getOldestPendingCreatedAt = () => getOldestPendingCreatedAt(this.oldestPendingCache);
	/** Drops the two scrape caches after a test seeds jobs or a caller changes queue state directly. */
	clearStatsCache(): void {
		this.statsCache.clear();
		this.oldestPendingCache.clear();
	}
	readonly recoverOrphanedRunning = recoverOrphanedRunning;
	readonly releaseClaimed = releaseClaimed;
	readonly trim = trim;
	readonly trimMany = trimMany;
	readonly purgeTerminalJobs = purgeTerminalJobs;
	readonly countTerminalJobs = countTerminalJobs;
}

export const workerJobRepository = new WorkerJobRepository();
