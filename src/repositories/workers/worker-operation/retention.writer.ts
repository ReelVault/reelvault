// awaits: sequential-file — statements in one transaction run in order: SQLite is synchronous and a later statement may depend on the earlier one
import { and, asc, gt, inArray, isNotNull, isNull, lt, type SQL } from "drizzle-orm";

import { DAY, serverConstants } from "@/config/server/server.constants";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { collectKeysetPages } from "@/integrations/drizzle-orm/query/keyset/keyset-pages.utils";
import { forEachChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";
import type { TerminalRowsPurgeOptions } from "@/repositories/workers/worker-jobs.types";
import { terminalStatusWhere } from "@/repositories/workers/worker-jobs.utils";
import { jobs, operations, TERMINAL_STATUSES } from "@/repositories/workers/worker-operation.utils";
import { createLoopYielder } from "@/utils/async/event-loop.utils";

/**
 * A chunk's delete is long enough on its own that every chunk is followed by an
 * event-loop hand-back: without it the awaits between transactions are only
 * microtasks and timers still wait for the whole sweep.
 */
const RETENTION_SLICE_MS = 0;

/**
 * Jobs one delete statement may remove before the loop is handed back. A chunk
 * bounds expired OPERATIONS, not the rows under them: one library-scan
 * operation held 30k jobs and a single chunk's job delete blocked the loop for
 * ~0.95 s on the 1 GB copy while its other chunks stayed at 1-4 ms. The paged
 * delete keeps every synchronous slice at the same few-ms scale as a
 * cancellation chunk.
 */
export const RETENTION_JOB_PAGE_SIZE = 500;

/**
 * Deletes the jobs matching `operationScope` in bounded pages, handing the loop
 * back between them. A chunk bounds expired OPERATIONS, not the rows under
 * them: one operation can hold tens of thousands of jobs, so every statement
 * stays bounded. The transaction stays open across the hand-back on purpose - a
 * resume either commits before it (row and jobs kept whole) or waits, and then
 * finds the row and jobs deleted whole, never half-deleted.
 */
async function deleteOperationJobsPaged(
	tx: DatabaseTransaction,
	operationScope: SQL,
	yieldLoop: () => Promise<void> | undefined,
): Promise<number> {
	let deleted = 0;
	for (;;) {
		const jobsResult = await tx
			.delete(jobs)
			.where(inArray(jobs.id, tx.select({ id: jobs.id }).from(jobs).where(operationScope).limit(RETENTION_JOB_PAGE_SIZE)));
		deleted += jobsResult.changes;
		if (jobsResult.changes < RETENTION_JOB_PAGE_SIZE) return deleted;

		await yieldLoop();
	}
}

/** Stamps terminal operations that have no retention deadline yet. Returns how many were stamped. */
export async function finalizeTerminalOperations(now: Date = new Date(), retentionDays = 7): Promise<number> {
	const retentionUntil = new Date(now.getTime() + retentionDays * DAY);
	const matching = await databaseFactory
		.getClient()
		.select({ id: operations.id })
		.from(operations)
		.where(and(inArray(operations.status, TERMINAL_STATUSES), isNull(operations.retentionUntil)));

	if (matching.length === 0) return 0;

	const ids = matching.map((m) => m.id);
	// One bounded transaction per chunk: a single transaction over every id
	// blocks the maintenance worker's event loop for the whole stamp. The
	// null-retention guard keeps it idempotent and the counter is reconciled
	// from each chunk's changes, so a concurrently stamped row is counted once.
	const yieldLoop = createLoopYielder(RETENTION_SLICE_MS);
	let stamped = 0;
	await forEachChunked(ids, async (chunkIds) => {
		stamped += await databaseFactory.transaction(
			async (tx) => {
				const result = await tx
					.update(operations)
					.set({ retentionUntil, updatedAt: now })
					.where(and(inArray(operations.id, chunkIds), isNull(operations.retentionUntil)));

				return result.changes;
			},
			{ immediate: true },
		);
		await yieldLoop();
	});

	return stamped;
}

/** Deletes expired terminal operations and their jobs. Returns how many operations were deleted. */
export async function cleanupExpiredOperations(now: Date = new Date(), retentionDays = 7): Promise<number> {
	// Stamp terminal operations with a retention deadline first — without this
	// the cleanup worker only ever saw rows that already had `retentionUntil`
	// (none), so it was a permanent no-op.
	await finalizeTerminalOperations(now, retentionDays);

	const expired = await databaseFactory.getClient().select({ id: operations.id }).from(operations).where(expiredOperationsWhere(now));

	if (expired.length === 0) return 0;

	const ids = expired.map((e) => e.id);

	// One bounded transaction per chunk instead of one over the whole backlog:
	// the delete of tens of thousands of jobs used to block the maintenance
	// worker's event loop for its entire duration. The counter is reconciled
	// from each chunk's changes, so concurrently removed operations are not
	// reported as deleted.
	const yieldLoop = createLoopYielder(RETENTION_SLICE_MS);
	let deletedOperations = 0;
	await forEachChunked(ids, async (chunkIds) => {
		deletedOperations += await databaseFactory.transaction(async (tx) => {
			// Re-assert the expiry inside the chunk: a resume committed after the
			// read above must keep its row and jobs. The job delete follows the
			// same still-expired set, so a resumed operation loses neither.
			const stillExpired = and(inArray(operations.id, chunkIds), expiredOperationsWhere(now));
			const expiredIds = tx.select({ id: operations.id }).from(operations).where(stillExpired);
			// One operation can hold tens of thousands of jobs, so the job delete is
			// paged: every statement is bounded and the loop is handed back between
			// pages.
			await deleteOperationJobsPaged(tx, inArray(jobs.operationId, expiredIds), yieldLoop);
			const result = await tx.delete(operations).where(stillExpired);

			return result.changes;
		});
		await yieldLoop();
	});

	return deletedOperations;
}

/**
 * Only terminal operations age out: a resumed (or otherwise live) operation can
 * carry a stale retention deadline and must never lose its row and jobs while
 * pending/running.
 */
function expiredOperationsWhere(now: Date): SQL | undefined {
	return and(isNotNull(operations.retentionUntil), lt(operations.retentionUntil, now), inArray(operations.status, TERMINAL_STATUSES));
}

/** Deletes the terminal operations matching `options`, page by page, with their jobs. */
export async function purgeTerminalOperations(
	options: TerminalRowsPurgeOptions = {},
): Promise<{ deletedOperationsCount: number; deletedJobsCount: number }> {
	const where = terminalOperationsWhere(options);
	const pageSize = serverConstants.database.queryChunkSize;
	const yieldLoop = createLoopYielder(RETENTION_SLICE_MS);
	let deletedJobsCount = 0;

	// Keyset-page instead of loading every matching operation id at once; each
	// page's job+operation deletes run in one transaction so a failure cannot
	// leave jobs deleted while their operation survives. The jobs of a page are
	// deleted in bounded pages too: one operation can hold tens of thousands.
	const deletedOperationsCount = await collectKeysetPages({
		pageSize,
		fetchPage: (cursor) =>
			databaseFactory
				.getClient()
				.select({ id: operations.id })
				.from(operations)
				.where(cursor ? and(where, gt(operations.id, cursor)) : where)
				.orderBy(asc(operations.id))
				.limit(pageSize),
		onPage: async (page) => {
			const opIds = page.map((row) => row.id);
			deletedJobsCount += await databaseFactory.transaction(async (tx) => {
				const deletedJobs = await deleteOperationJobsPaged(tx, inArray(jobs.operationId, opIds), yieldLoop);
				await tx.delete(operations).where(inArray(operations.id, opIds));

				return deletedJobs;
			});
		},
		betweenPages: yieldLoop,
	});

	return { deletedOperationsCount, deletedJobsCount };
}

/** What `purgeTerminalOperations` would delete with the same filters: the operations and the jobs grouped under them. */
export async function countTerminalOperations(
	options: TerminalRowsPurgeOptions = {},
): Promise<{ deletedOperationsCount: number; deletedJobsCount: number }> {
	const where = terminalOperationsWhere(options);
	const client = databaseFactory.getClient();
	const [deletedOperationsCount, deletedJobsCount] = await Promise.all([
		client.$count(operations, where),
		client.$count(jobs, inArray(jobs.operationId, client.select({ id: operations.id }).from(operations).where(where))),
	]);

	return { deletedOperationsCount, deletedJobsCount };
}

function terminalOperationsWhere(options: TerminalRowsPurgeOptions): SQL | undefined {
	const conditions = [terminalStatusWhere(operations.status, options)];
	if (options.cutoffDate) {
		conditions.push(lt(operations.createdAt, options.cutoffDate));
	}

	return and(...conditions);
}
