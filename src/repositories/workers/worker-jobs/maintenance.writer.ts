import { and, count, eq, inArray, isNull, min, sql } from "drizzle-orm";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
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
import type { MemoryCache } from "@/utils/cache/memory.cache";

const UNREGISTERED_WORKER_CODE = "worker.unregistered";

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
 * The failure details and every operation counter move in one transaction, so
 * a crash cannot leave jobs failed with stale operation totals.
 */
export async function terminalizePendingForUnregisteredWorker(workerId: string): Promise<number> {
	const now = new Date();

	return await databaseFactory.transaction(async (tx) => {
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
			.where(and(eq(items.workerId, workerId), eq(items.status, "pending")))
			.returning({ id: items.id, operationId: items.operationId });

		await applyOperationCounts(toOperationCounts(failed), (operationId, amount) => markPendingJobsFailed(operationId, now, tx, amount));

		return failed.length;
	});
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
 * Retention trim for many workers in one statement: a per-worker ROW_NUMBER
 * decides which standalone terminal jobs survive. Replaces the per-worker
 * DELETE loop in the weekly cleanup (previously up to two DELETEs per
 * registered worker).
 */
export async function trimMany(status: WorkerItemStatus, keepCounts: ReadonlyMap<string, number>): Promise<number> {
	if (keepCounts.size === 0) return 0;

	const workerIds = [...keepCounts.keys()];
	const keepCase = sql.join(
		workerIds.map((workerId) => sql`WHEN ${workerId} THEN ${keepCounts.get(workerId) ?? 0}`),
		sql` `,
	);
	const result = await databaseFactory
		.getClient()
		.delete(items)
		.where(sql`
		${items.id} IN (
			SELECT id FROM (
				SELECT id, worker_id, ROW_NUMBER() OVER (
					PARTITION BY worker_id ORDER BY completed_at DESC, created_at DESC
				) AS rn
				FROM ${items}
				WHERE ${and(inArray(items.workerId, workerIds), eq(items.status, status), isNull(items.operationId))}
			) WHERE rn > CASE worker_id ${keepCase} ELSE 0 END
		)
	`);

	return result.changes;
}

export async function purgeTerminalJobs(options: TerminalRowsPurgeOptions = {}): Promise<number> {
	// `changes` avoids materializing every deleted id (weekly purge can span
	// hundreds of thousands of rows on a busy ingest box).
	const result = await databaseFactory.getClient().delete(items).where(terminalStandaloneJobsWhere(options));

	return result.changes;
}

/** Rows `purgeTerminalJobs` would delete with the same filters; nothing is removed. */
export async function countTerminalJobs(options: TerminalRowsPurgeOptions = {}): Promise<number> {
	return await databaseFactory.getClient().$count(items, terminalStandaloneJobsWhere(options));
}
