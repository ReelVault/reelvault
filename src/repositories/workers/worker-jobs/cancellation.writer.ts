import { and, asc, desc, eq, gt, inArray, type SQL, sql } from "drizzle-orm";
import type { SQLiteUpdateSetSource } from "drizzle-orm/sqlite-core";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { forEachChunked, mapChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";
import type { CancelledClaimJob, WorkerItem } from "@/repositories/workers/worker-jobs.types";
import {
	activeJobStatusWhere,
	applyOperationCounts,
	items,
	RELEASE_CLAIM,
	runningJobWhere,
	toOperationCounts,
} from "@/repositories/workers/worker-jobs.utils";
import { workerOperationRepository } from "@/repositories/workers/worker-operation/worker-operation.repository";
import { toMap, unique } from "@/utils/array/array.utils";
import { createLoopYielder } from "@/utils/async/event-loop.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { isNullish } from "@/utils/types/type.utils";

export async function cancelPending(id: string, onCancelled?: (jobs: CancelledClaimJob[]) => void): Promise<boolean> {
	const outcome = await databaseFactory.transaction(async (tx) => {
		const client = databaseFactory.getClient({ tx });
		const now = new Date();
		// The guarded UPDATE reports both "missing" and "not pending" as an empty
		// result — the leading existence SELECT was redundant.
		const [updated] = await client
			.update(items)
			.set({ status: "cancelled", completedAt: now, updatedAt: now })
			.where(and(eq(items.id, id), eq(items.status, "pending")))
			.returning({
				id: items.id,
				operationId: items.operationId,
				workerId: items.workerId,
				dedupeKey: items.dedupeKey,
				referenceId: items.referenceId,
				data: items.data,
			});

		if (!updated) return null;

		if (updated.operationId) {
			await workerOperationRepository.markPendingJobsCancelled(updated.operationId, now, tx, 1);
		}

		const cascaded = await cascadeCancel(tx, [id], now);

		return [updated, ...cascaded];
	});
	if (!outcome) return false;
	if (outcome.length > 0) onCancelled?.(outcome);

	return true;
}

/**
 * Cancels every pending dependent (transitively) of the given parent jobs,
 * set-based: one SELECT per dependency level, one bulk UPDATE, and one counter
 * update per affected operation. The old per-row recursion issued a query per
 * dependent and could stall the event loop for seconds on large operations.
 */
export async function cascadeCancel(tx: DatabaseTransaction, parentIds: string[], now: Date): Promise<CancelledClaimJob[]> {
	let frontier = parentIds;
	const visited = new Set<string>(parentIds);
	const affected: CancelledClaimJob[] = [];

	while (frontier.length > 0) {
		const dependents = await mapChunked(frontier, (chunkIds) =>
			tx
				.select({
					id: items.id,
					operationId: items.operationId,
					workerId: items.workerId,
					dedupeKey: items.dedupeKey,
					referenceId: items.referenceId,
					data: items.data,
				})
				.from(items)
				.where(and(inArray(items.dependsOnJobId, chunkIds), eq(items.status, "pending"))),
		);

		// Statuses are written after the walk, so a pending dependency cycle would
		// otherwise keep the frontier alive forever. A visited set stops at the
		// first repeated row.
		const next = dependents.filter((dependent) => !visited.has(dependent.id));
		if (next.length === 0) break;

		for (const dependent of next) visited.add(dependent.id);
		affected.push(...next);
		frontier = next.map((dependent) => dependent.id);
	}

	if (affected.length === 0) return [];

	// A diamond-shaped dependency graph reaches a job from two levels; the UPDATE
	// runs once, so count each id once as well.
	const uniqueAffected = [...toMap(affected, (row) => row.id).values()];

	await forEachChunked(uniqueAffected, (chunkRows) =>
		tx
			.update(items)
			.set({ status: "cancelled", completedAt: now, updatedAt: now })
			.where(
				and(
					inArray(
						items.id,
						chunkRows.map((row) => row.id),
					),
					eq(items.status, "pending"),
				),
			),
	);

	await applyOperationCounts(toOperationCounts(uniqueAffected), (operationId, amount) =>
		workerOperationRepository.markPendingJobsCancelled(operationId, now, tx, amount),
	);

	return uniqueAffected;
}

/**
 * Bulk form of {@link cancelPending} for a claim pass's blocked candidates:
 * one guarded UPDATE transitions every root still pending, one cascade takes
 * their dependents, and one counter update per operation covers the roots.
 * A root that is also a dependent of another root transitions and counts
 * exactly once, in the root UPDATE, never again in the cascade.
 */
export async function cancelPendingIds(ids: readonly string[], tx: DatabaseTransaction, now: Date): Promise<CancelledClaimJob[]> {
	if (ids.length === 0) return [];

	const updated: CancelledClaimJob[] = [];
	await forEachChunked(ids, async (chunkIds) => {
		const rows = await tx
			.update(items)
			.set({ status: "cancelled", completedAt: now, updatedAt: now })
			.where(and(inArray(items.id, chunkIds), eq(items.status, "pending")))
			.returning({
				id: items.id,
				operationId: items.operationId,
				workerId: items.workerId,
				dedupeKey: items.dedupeKey,
				referenceId: items.referenceId,
				data: items.data,
			});
		updated.push(...rows);
	});

	if (updated.length === 0) return [];

	// The cascade runs before the root counters, as in cancelPendingWhere:
	// both steps settle the rows transitioned above, in that order.
	const cascaded = await cascadeCancel(
		tx,
		updated.map((row) => row.id),
		now,
	);
	await applyOperationCounts(toOperationCounts(updated), (operationId, amount) =>
		workerOperationRepository.markPendingJobsCancelled(operationId, now, tx, amount),
	);

	return [...updated, ...cascaded];
}

export async function cancelRunning(id: string, claimToken?: string): Promise<boolean> {
	const now = new Date();

	return await databaseFactory.transaction(
		async (tx) =>
			await terminalizeRunning(tx, {
				id,
				claimToken,
				values: { status: "cancelled", ...RELEASE_CLAIM, completedAt: now, updatedAt: now },
				afterUpdated: async (updatedJob, transaction) => {
					if (updatedJob.operationId) {
						await workerOperationRepository.markJobFinished(updatedJob.operationId, "cancelled", now, transaction);
					}
				},
			}),
	);
}

/**
 * Rows one cancellation transaction may transition. Measured warm on this
 * host: 500 keeps a slice at ~5-9 ms median (worst ~21 ms), while one
 * unbounded UPDATE blocked the loop for ~1.0 s at 100k rows (~156 ms at
 * 16k). Splitting costs ~20% wall time at 16k and ~80% at 100k (per-chunk
 * commit and checkpoint work) in exchange for releasing the lock between
 * chunks.
 */
export const CANCEL_PENDING_CHUNK_SIZE = 500;

/**
 * A chunk commits and then hands the loop back. The awaits between
 * bun:sqlite transactions are microtasks only, so without this explicit wait
 * timers still run after the whole pass (measured: a 100k-row cancel blocked
 * 1.45 s while its longest chunk was 28 ms).
 */
const CANCEL_PENDING_SLICE_MS = 0;

/**
 * Cancels every pending row matching `where`, cascades to their dependents and
 * lets the caller sync the operation counters per chunk. Work is split into
 * bounded transactions so a large backlog never blocks the event loop for the
 * whole pass; each chunk commits its own rows, cascade and counters, so the
 * operation counters stay reconciled with the rows already cancelled even if a
 * later chunk fails. `onCancelled` is called once per committed chunk and the
 * returned count covers every job it reported: roots and cascaded dependents,
 * each exactly once.
 */
async function cancelPendingWhere(
	where: SQL | undefined,
	now: Date,
	applyCounts: (tx: DatabaseTransaction, rows: Array<{ operationId: string | null }>) => Promise<void>,
	onCancelled?: (jobs: CancelledClaimJob[]) => void,
): Promise<number> {
	// `.where(undefined)` matches every row, so a missing condition is refused before anything is written.
	if (isNullish(where)) {
		throw new DomainError("internal", "Cancelling pending jobs requires a condition", { code: "worker.cancel_condition_missing" });
	}

	// The pending guard is what lets a chunk make progress without an id
	// cursor: a transitioned row leaves the match set. It also keeps the
	// UPDATE keyed on the primary key alone (a second status predicate makes
	// SQLite scan the whole pending index for every chunk).
	const pendingWhere = sql`${where} AND ${eq(items.status, "pending")}`;
	// The backlog is read once: a yielded loop lets other work enqueue new
	// pending rows, and chasing them would keep the pass alive indefinitely.
	// The pass is capped at that count of roots (plus the dependents its cascade
	// takes); a row enqueued meanwhile may still be picked up in a later chunk,
	// and whatever is left over is the next call's work.
	let remaining = await databaseFactory.getClient().$count(items, pendingWhere);
	const yieldLoop = createLoopYielder(CANCEL_PENDING_SLICE_MS);
	let cancelledCount = 0;
	while (remaining > 0) {
		const outcome = await cancelPendingChunk(pendingWhere, now, applyCounts);
		if (outcome.cancelled.length > 0) onCancelled?.(outcome.cancelled);
		cancelledCount += outcome.cancelled.length;
		remaining -= outcome.roots;
		if (outcome.roots < CANCEL_PENDING_CHUNK_SIZE) break;
		await yieldLoop();
	}

	return cancelledCount;
}

/** One bounded transaction of {@link cancelPendingWhere}. */
async function cancelPendingChunk(
	pendingWhere: SQL,
	now: Date,
	applyCounts: (tx: DatabaseTransaction, rows: Array<{ operationId: string | null }>) => Promise<void>,
): Promise<{ roots: number; cancelled: CancelledClaimJob[] }> {
	return await databaseFactory.transaction(async (tx) => {
		const chunkIds = (await tx.select({ id: items.id }).from(items).where(pendingWhere).limit(CANCEL_PENDING_CHUNK_SIZE)).map(
			(row) => row.id,
		);
		if (chunkIds.length === 0) return { roots: 0, cancelled: [] };

		// The chunk was read pending in this same transaction (the write lock is
		// held), so the id list is the exact set to transition.
		const updated = await tx
			.update(items)
			.set({ status: "cancelled", completedAt: now, updatedAt: now })
			.where(inArray(items.id, chunkIds))
			.returning({
				id: items.id,
				operationId: items.operationId,
				workerId: items.workerId,
				dedupeKey: items.dedupeKey,
				referenceId: items.referenceId,
				data: items.data,
			});

		const cascaded = await cascadeCancel(
			tx,
			updated.map((row) => row.id),
			now,
		);
		await applyCounts(tx, updated);

		return { roots: updated.length, cancelled: [...updated, ...cascaded] };
	});
}

export async function cancelPendingByOperation(operationId: string, onCancelled?: (jobs: CancelledClaimJob[]) => void): Promise<number> {
	const now = new Date();

	return await cancelPendingWhere(
		and(eq(items.operationId, operationId), eq(items.status, "pending")),
		now,
		async (tx, rows) => {
			await workerOperationRepository.markPendingJobsCancelled(operationId, now, tx, rows.length);
		},
		onCancelled,
	);
}

export async function findPendingByOperation(operationId: string): Promise<WorkerItem[]> {
	return await databaseFactory
		.getClient()
		.select()
		.from(items)
		.where(and(eq(items.operationId, operationId), eq(items.status, "pending")));
}

export async function findRunningByOperation(operationId: string): Promise<WorkerItem[]> {
	return await databaseFactory
		.getClient()
		.select()
		.from(items)
		.where(and(eq(items.operationId, operationId), eq(items.status, "running")));
}

/** Jobs of an operation (newest first) — used to read a single-job operation's result. */
export async function findByOperation(operationId: string, limit = 1): Promise<WorkerItem[]> {
	return await databaseFactory
		.getClient()
		.select()
		.from(items)
		.where(eq(items.operationId, operationId))
		.orderBy(desc(items.createdAt))
		.limit(limit);
}

/** Active (pending/running) operation ids among the given set — batch probe for the session reaper. */
export async function findActiveOperations(operationIds: readonly string[], tx?: DatabaseTransaction): Promise<Set<string>> {
	const ids = unique(operationIds.filter(Boolean));
	if (ids.length === 0) return new Set();

	const rows = await mapChunked(ids, (chunkIds) =>
		databaseFactory
			.getClient({ tx })
			.selectDistinct({ operationId: items.operationId })
			.from(items)
			.where(and(inArray(items.operationId, chunkIds), activeJobStatusWhere)),
	);

	return new Set(rows.map((row) => row.operationId).filter((operationId): operationId is string => operationId !== null));
}

/** Cancelled jobs of an operation — the re-enqueue source for admin "resume". */
export async function findCancelledByOperation(operationId: string, limit = 5000, afterId?: string): Promise<WorkerItem[]> {
	const conditions = [eq(items.operationId, operationId), eq(items.status, "cancelled")];
	if (afterId) conditions.push(gt(items.id, afterId));

	return await databaseFactory
		.getClient()
		.select()
		.from(items)
		.where(and(...conditions))
		.orderBy(asc(items.id))
		.limit(limit);
}

/** Cancelled-job count for an operation — pre-set as the resume total. */
export async function countCancelledByOperation(operationId: string): Promise<number> {
	return await databaseFactory.getClient().$count(items, and(eq(items.operationId, operationId), eq(items.status, "cancelled")));
}

export async function cancelAllPending(workerId?: string, onCancelled?: (jobs: CancelledClaimJob[]) => void): Promise<number> {
	const now = new Date();
	const conditions = [eq(items.status, "pending")];
	if (workerId) conditions.push(eq(items.workerId, workerId));

	return await cancelPendingWhere(
		and(...conditions),
		now,
		async (tx, rows) => {
			// Keep operation counters in sync, decrementing pendingItems (not runningItems).
			await applyOperationCounts(toOperationCounts(rows), (operationId, amount) =>
				workerOperationRepository.markPendingJobsCancelled(operationId, now, tx, amount),
			);
		},
		onCancelled,
	);
}

export async function cancelAllRunning(workerId?: string): Promise<number> {
	const now = new Date();
	const conditions = [eq(items.status, "running")];
	if (workerId) conditions.push(eq(items.workerId, workerId));

	return await databaseFactory.transaction(async (tx) => {
		// Counters come from the rows actually transitioned in the same
		// transaction — a pre-read snapshot could include a job that completed
		// between the SELECT and the UPDATE, skewing the operation counters.
		const cancelled = await tx
			.update(items)
			.set({ status: "cancelled", ...RELEASE_CLAIM, completedAt: now, updatedAt: now })
			.where(and(...conditions))
			.returning({ id: items.id, operationId: items.operationId });

		await applyOperationCounts(toOperationCounts(cancelled), (operationId, amount) =>
			workerOperationRepository.markJobFinished(operationId, "cancelled", now, tx, amount),
		);

		return cancelled.length;
	});
}

export async function terminalizeRunning(
	tx: DatabaseTransaction,
	{
		id,
		runnerId,
		claimToken,
		attempts,
		values,
		afterUpdated,
	}: {
		id: string;
		runnerId?: string | undefined;
		claimToken?: string | undefined;
		attempts?: number | undefined;
		values: SQLiteUpdateSetSource<typeof items>;
		afterUpdated: (updatedJob: { operationId: string | null }, tx: DatabaseTransaction) => Promise<void>;
	},
): Promise<boolean> {
	const updated = await tx
		.update(items)
		.set(values)
		.where(runningJobWhere(id, runnerId, claimToken, attempts))
		.returning({ id: items.id, operationId: items.operationId });

	const updatedJob = updated[0];
	if (!updatedJob) return false;

	await afterUpdated(updatedJob, tx);

	return true;
}
