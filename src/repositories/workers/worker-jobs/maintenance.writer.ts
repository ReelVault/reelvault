import { and, count, desc, eq, inArray, isNull, min, sql } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { pruneBefore } from "@/integrations/drizzle-orm/query/table-access/prune.utils";
import type { TerminalRowsPurgeOptions, WorkerItemStats, WorkerItemStatus } from "@/repositories/workers/worker-jobs.types";
import {
	applyOperationCounts,
	items,
	operations,
	RELEASE_CLAIM,
	terminalStandaloneJobsWhere,
	toOperationCounts,
} from "@/repositories/workers/worker-jobs.utils";
import { buildCompletedAtCase, buildProgressPercentCase, buildStatusCase } from "@/repositories/workers/worker-operation/sql.builder";
import { createLoopYielder } from "@/utils/async/event-loop.utils";
import type { MemoryCache } from "@/utils/cache/memory.cache";

const UNREGISTERED_WORKER_CODE = "worker.unregistered";

/**
 * Synchronous work between event-loop hand-backs in the maintenance sweeps.
 * Zero hands back after every bounded statement: each one is milliseconds on
 * its own, and a weekly maintenance pass can afford the wait.
 */
const MAINTENANCE_SLICE_MS = 0;

/** Jobs one trim statement may rank and remove: a worker's whole backlog no longer runs in one slice. */
const TRIM_PAGE_SIZE = 250;

/** Pending jobs one terminalize transaction may fail: bounds its UPDATE, RETURNING and counter writes. */
const UNREGISTERED_TERMINALIZE_PAGE_SIZE = 500;

/**
 * A purge without an age removes every terminal row. `pruneBefore` deletes
 * rows before a cutoff and every stored timestamp is far below the largest
 * valid Date, so the unbounded request still goes through the shared bounded
 * sweep.
 */
const PURGE_ALL_CUTOFF = new Date(8_640_000_000_000_000);

/**
 * Moves pending items of an operation to failed. `markJobFinished` decrements
 * running items, but these rows never claimed a slot: the pending counter is
 * the one that must fall. Status, progress and completion mirror its terminal
 * transitions so an operation whose last job was orphaned also closes.
 */
async function markPendingJobsFailed(operationId: string, now: Date, tx: DatabaseTransaction, amount: number): Promise<void> {
	const newFailed = sql`${operations.failedItems} + ${amount}`;
	const newFinished = sql`(${operations.completedItems} + ${newFailed} + ${operations.cancelledItems})`;

	await tx
		.update(operations)
		.set({
			pendingItems: sql`MAX(${operations.pendingItems} - ${amount}, 0)`,
			failedItems: newFailed,
			progressPercent: buildProgressPercentCase(operations.runningItems, newFinished),
			status: buildStatusCase(
				operations.runningItems,
				sql`WHEN ${newFinished} >= ${operations.totalItems} AND ${operations.runningItems} = 0 THEN
					CASE
						WHEN ${operations.cancelRequested} OR ${operations.cancelledItems} > 0 THEN 'cancelled'
						WHEN ${newFailed} > 0 THEN 'failed'
						ELSE 'completed'
					END
				WHEN ${operations.runningItems} = 0 AND ${operations.totalItems} - ${newFinished} > 0 THEN 'pending'`,
			),
			completedAt: buildCompletedAtCase(operations.runningItems, newFinished, now),
			updatedAt: now,
		})
		.where(eq(operations.id, operationId));
}

/**
 * Terminalizes the pending jobs of a worker whose definition was removed
 * without an explicit unregisterWorker call (an orphan from a previous boot).
 * One bounded page per transaction: the page's UPDATE, its RETURNING and the
 * per-operation counter writes commit together, so a crash still cannot leave
 * jobs failed with stale operation totals, and the loop is handed back between
 * pages instead of blocking the poller for the whole backlog.
 */
export async function terminalizePendingForUnregisteredWorker(workerId: string): Promise<number> {
	const now = new Date();
	const yieldLoop = createLoopYielder(MAINTENANCE_SLICE_MS);
	let failedTotal = 0;
	for (;;) {
		const page = await databaseFactory.transaction(async (tx) => {
			// A page of pending ids first: Drizzle cannot limit an UPDATE portably,
			// and the UPDATE then touches exactly this page.
			const pending = await tx
				.select({ id: items.id })
				.from(items)
				.where(and(eq(items.workerId, workerId), eq(items.status, "pending")))
				.limit(UNREGISTERED_TERMINALIZE_PAGE_SIZE);
			if (pending.length === 0) return { selected: 0, failed: 0 };

			// Drizzle cannot build a per-row JSON value from row columns. SQLite
			// composes the details from each job's own id and attempts inside the
			// same guarded UPDATE, rather than issuing one statement per job.
			const failed = await tx
				.update(items)
				.set({
					status: "failed",
					error: "Pending job of an unregistered worker",
					result: sql`json_object(
						'code', ${UNREGISTERED_WORKER_CODE},
						'params', json_object(),
						'jobType', ${items.workerId},
						'jobId', ${items.id},
						'attempts', ${items.attempts},
						'labelKey', ${UNREGISTERED_WORKER_CODE}
					)`,
					...RELEASE_CLAIM,
					completedAt: now,
					updatedAt: now,
				})
				.where(
					and(
						inArray(
							items.id,
							pending.map((row) => row.id),
						),
						eq(items.status, "pending"),
					),
				)
				.returning({ id: items.id, operationId: items.operationId });

			await applyOperationCounts(toOperationCounts(failed), (operationId, amount) => markPendingJobsFailed(operationId, now, tx, amount));

			return { selected: pending.length, failed: failed.length };
		});

		failedTotal += page.failed;
		// A page that selected nothing is the end; one whose rows were all claimed
		// meanwhile made no progress and must not spin.
		if (page.selected === 0 || page.failed === 0) break;
		await yieldLoop();
	}

	return failedTotal;
}

export async function getStats(cache: MemoryCache<WorkerItemStats[]>): Promise<WorkerItemStats[]> {
	return await cache.getOrSet("all", async () => {
		return await databaseFactory
			.getClient()
			.select({
				workerId: items.workerId,
				status: items.status,
				count: count(),
			})
			.from(items)
			.groupBy(items.workerId, items.status);
	});
}

/**
 * Oldest enqueue time still waiting in the queue. `worker_jobs_status_created_idx`
 * serves the MIN aggregate without a scan, and the caller caches the result with
 * the queue counters so a scrape does not repeat the read.
 */
export async function getOldestPendingCreatedAt(cache: MemoryCache<Date | null>): Promise<Date | undefined> {
	const createdAt = await cache.getOrSet("oldest-pending", async () => {
		const rows = await databaseFactory
			.getClient()
			.select({ oldest: min(items.createdAt) })
			.from(items)
			.where(eq(items.status, "pending"));

		return rows[0]?.oldest ?? null;
	});

	return createdAt ?? undefined;
}

export async function trim(workerId: string, status: WorkerItemStatus, keepCount: number): Promise<number> {
	return await trimMany(status, new Map([[workerId, keepCount]]));
}

/**
 * Retention trim for many workers: keeps the newest `keepCount` standalone
 * terminal jobs per worker, read in the
 * `worker_jobs_worker_completed_created_idx` order from a fixed offset
 * (`keepCount`). One statement therefore ranks at most one page past the keep
 * window instead of a worker's whole backlog (50k rows was ~300 ms of
 * synchronous work). Rows are only removed past the window, so the offset stays
 * valid on the next round.
 *
 * Each round is one DELETE and therefore atomic, but the trim as a whole is
 * best-effort retention: a throw between rounds leaves some old rows behind,
 * and the next weekly pass reruns the same keep-N computation and finishes the
 * job - no row is ever half-deleted or lost.
 */
export async function trimMany(status: WorkerItemStatus, keepCounts: ReadonlyMap<string, number>): Promise<number> {
	if (keepCounts.size === 0) return 0;

	// A trim round is about two milliseconds of work, so the 1 ms timer wait
	// would be a third of the wall; a 0 ms turn still reaches poll within about
	// two slices (event-loop.utils), which keeps the timer gap bounded too.
	const yieldLoop = createLoopYielder(MAINTENANCE_SLICE_MS, { primitive: "turn" });
	let deleted = 0;
	for (const [workerId, keepCount] of keepCounts) {
		const scope = and(eq(items.workerId, workerId), eq(items.status, status), isNull(items.operationId));
		for (;;) {
			const client = databaseFactory.getClient();
			const victims = client
				.select({ id: items.id })
				.from(items)
				.where(scope)
				.orderBy(desc(items.completedAt), desc(items.createdAt), desc(items.id))
				.limit(TRIM_PAGE_SIZE)
				.offset(keepCount);
			const result = await client.delete(items).where(inArray(items.id, victims));
			deleted += result.changes;
			if (result.changes < TRIM_PAGE_SIZE) break;

			await yieldLoop();
		}
	}

	return deleted;
}

export async function purgeTerminalJobs(options: TerminalRowsPurgeOptions = {}): Promise<number> {
	// `changes` avoids materializing every deleted id (weekly purge can span
	// hundreds of thousands of rows on a busy ingest box). Going through the
	// shared `pruneBefore` sweep keeps every DELETE batch bounded and hands the
	// loop back between batches, instead of one statement over the whole range.
	return await pruneBefore({
		table: items,
		column: items.createdAt,
		idColumn: items.id,
		cutoff: options.cutoffDate ?? PURGE_ALL_CUTOFF,
		extraCondition: terminalStandaloneJobsWhere({ status: options.status }),
	});
}

/** Rows `purgeTerminalJobs` would delete with the same filters; nothing is removed. */
export async function countTerminalJobs(options: TerminalRowsPurgeOptions = {}): Promise<number> {
	return await databaseFactory.getClient().$count(items, terminalStandaloneJobsWhere(options));
}
