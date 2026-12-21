import { and, asc, eq, inArray, isNotNull, isNull, lt, lte, ne, notInArray, or, type SQL, sql } from "drizzle-orm";
import type { SQLiteUpdateSetSource } from "drizzle-orm/sqlite-core";

import { MINUTE } from "@/config/server/server.constants";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { forEachChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";
import type { CancelledClaimJob, ClaimNextInput, WorkerFailureDetails, WorkerItem } from "@/repositories/workers/worker-jobs.types";
import { applyOperationCounts, items, operations, RELEASE_CLAIM, toOperationCounts } from "@/repositories/workers/worker-jobs.utils";
import { workerOperationRepository } from "@/repositories/workers/worker-operation/worker-operation.repository";
import { type WorkerExecutionRecord, workerSchedulesRepository } from "@/repositories/workers/worker-schedules.repository";
import { errorMessage } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { isNotNullish } from "@/utils/types/type.utils";

import { cancelPendingIds, cascadeCancel, terminalizeRunning } from "./cancellation.writer";
import { loadParentStatuses } from "./intake.repository";

/**
 * Claims every runnable job for one worker in a single transaction, up to
 * `max` — the sequential `claimNext` re-ran recover/candidates/counts and
 * fetched-and-discarded the same 20 candidates per claimed job, which made
 * draining a large enqueue cost ~5 queries per item. Claim semantics are
 * identical: per-row guarded UPDATE, in-transaction running count, dead
 * parents cancelled, per-operation counters incremented.
 */
export async function claimNextBatch(
	input: ClaimNextInput,
	max: number,
	onBlockedCancelled?: (jobs: CancelledClaimJob[]) => void,
): Promise<WorkerItem[]> {
	if (max <= 0) return [];

	const { workerId, now } = input;
	const [pending] = await databaseFactory
		.getClient()
		.select({ id: items.id })
		.from(items)
		.where(and(eq(items.workerId, workerId), eq(items.status, "pending"), lte(items.runAt, now)))
		.limit(1);
	if (!pending) return [];

	const [batch] = await claimNextBatchMany([{ input, max }], onBlockedCancelled);

	return batch ?? [];
}

/**
 * Claims from every eligible worker in one write transaction. The poller used
 * to open one `BEGIN IMMEDIATE` per worker (dozens on a full queue), blocking
 * every other writer between them. All passes share the same lock window here.
 */
export async function claimNextBatchMany(
	entries: ReadonlyArray<{ input: ClaimNextInput; max: number }>,
	onBlockedCancelled?: (jobs: CancelledClaimJob[]) => void,
): Promise<WorkerItem[][]> {
	if (entries.length === 0) return [];

	const cancelledJobs: CancelledClaimJob[] = [];
	const claimedBatches = await databaseFactory.transaction(
		async (tx) => {
			const batches: WorkerItem[][] = [];
			for (const { input, max } of entries) {
				if (max <= 0) {
					batches.push([]);

					continue;
				}

				batches.push(await claimRunnableItems(tx, input, max, cancelledJobs));
			}

			return batches;
		},
		// The claim reads candidates before it writes; a deferred BEGIN fails with
		// SQLITE_BUSY_SNAPSHOT when the main connection commits in that window.
		{ immediate: true },
	);
	if (cancelledJobs.length > 0) onBlockedCancelled?.(cancelledJobs);

	return claimedBatches;
}

/** Why a candidate cannot be claimed, or null when it can. */
function claimBlocker(
	candidate: { operationId?: string | null; dependsOnJobId?: string | null },
	parentStatuses: Map<string, string | undefined>,
	cancelledOperations: ReadonlySet<string>,
): "cancelled" | "parent-failed" | "parent-pending" | null {
	if (candidate.operationId && cancelledOperations.has(candidate.operationId)) return "cancelled";

	const parentStatus = candidate.dependsOnJobId ? parentStatuses.get(candidate.dependsOnJobId) : undefined;
	if (parentStatus === "failed" || parentStatus === "cancelled") return "parent-failed";
	if (parentStatus === "pending" || parentStatus === "running") return "parent-pending";

	return null;
}

/** Running count as an uncorrelated scalar subquery, folded into the candidates SELECT (same value on every row). */
function runningCountSubquery(workerId: string) {
	return sql<number>`(select count(*) from ${items} where ${items.workerId} = ${workerId} and ${items.status} = 'running')`.mapWith(Number);
}

/** One claim pass inside its transaction: recovers expired leases, then claims runnable candidates up to `max`. */
async function claimRunnableItems(
	tx: DatabaseTransaction,
	input: ClaimNextInput,
	max: number,
	cancelledJobs: CancelledClaimJob[],
): Promise<WorkerItem[]> {
	const { workerId, concurrency, now } = input;
	await recoverExpired(workerId, now, tx, input.excludeActiveIds, cancelledJobs);

	// Claim decisions need only these columns — the arbitrary `data` JSON payload
	// would be materialized per poll for discarded candidates; claimed rows return
	// full data via the guarded UPDATE ... RETURNING; running count folds in as a scalar subquery.
	const candidates = await tx
		.select({
			id: items.id,
			workerId: items.workerId,
			operationId: items.operationId,
			dependsOnJobId: items.dependsOnJobId,
			attempts: items.attempts,
			maxAttempts: items.maxAttempts,
			priority: items.priority,
			runAt: items.runAt,
			runningCount: runningCountSubquery(workerId),
		})
		.from(items)
		.where(and(eq(items.workerId, workerId), eq(items.status, "pending"), lte(items.runAt, now)))
		.orderBy(asc(items.priority), asc(items.runAt), asc(items.createdAt))
		.limit(Math.max(max, 20, concurrency * 2));
	let runningCount = candidates[0]?.runningCount ?? 0;

	const parentStatuses = await loadParentStatuses(candidates, tx);
	// A cancel request and this claim are separate statements: consult the
	// operations table so a job of a just-cancelled operation can never start.
	const operationIds = [...new Set(candidates.flatMap((candidate) => (candidate.operationId ? [candidate.operationId] : [])))];
	let cancelledOperationIds: string[] = [];
	if (operationIds.length > 0) {
		const cancelledRows = await tx
			.select({ id: operations.id })
			.from(operations)
			.where(and(inArray(operations.id, operationIds), or(eq(operations.cancelRequested, true), eq(operations.status, "cancelled"))));
		cancelledOperationIds = cancelledRows.map((row) => row.id);
	}
	const cancelledOperations = new Set(cancelledOperationIds);
	const claimable: Array<{ id: string; operationId: string | null }> = [];
	// Blocked candidates cancel after the scan, in one bulk pass: blocker
	// decisions above read the pre-scan snapshots, so deferring the writes
	// changes no outcome, and the pass still lands before the claim UPDATE.
	const blockedIds: string[] = [];

	for (const candidate of candidates) {
		if (claimable.length >= max) break;

		const blocker = claimBlocker(candidate, parentStatuses, cancelledOperations);
		if (blocker === "cancelled" || blocker === "parent-failed") {
			blockedIds.push(candidate.id);
			continue;
		}

		if (blocker === "parent-pending") {
			continue; // Prerequisite not finished yet (completed or gone → claimable)
		}

		if (runningCount >= concurrency) break;

		// Count the rows this pass will claim before the single UPDATE runs.
		runningCount++;
		claimable.push({ id: candidate.id, operationId: candidate.operationId });
	}

	if (blockedIds.length > 0) cancelledJobs.push(...(await cancelPendingIds(blockedIds, tx, new Date())));

	if (claimable.length === 0) return [];

	// Every consumer of a claim token scopes it by job id (and runner id), so
	// one token for the batch cannot let a stale attempt touch a sibling job.
	const claimToken = crypto.randomUUID();
	const claimedRows = await tx
		.update(items)
		.set({
			status: "running",
			attempts: sql`${items.attempts} + 1`,
			runnerId: input.runnerId,
			claimToken,
			leaseUntil: new Date(now.getTime() + input.timeoutMs),
			startedAt: now,
			updatedAt: now,
		})
		.where(
			and(
				inArray(
					items.id,
					claimable.map((candidate) => candidate.id),
				),
				eq(items.status, "pending"),
			),
		)
		.returning();

	// `UPDATE ... RETURNING` has no guaranteed order; restore candidate order.
	const claimedById = new Map(claimedRows.map((row) => [row.id, row]));
	const claimedItems = claimable.map((candidate) => claimedById.get(candidate.id)).filter((row) => isNotNullish(row));
	const startedByOperation = new Map<string, number>();
	for (const claimed of claimedItems) {
		if (claimed.operationId) {
			startedByOperation.set(claimed.operationId, (startedByOperation.get(claimed.operationId) ?? 0) + 1);
		}
	}

	// One counter update per operation instead of one per claimed job.
	await applyOperationCounts(startedByOperation, (operationId, amount) =>
		workerOperationRepository.markJobStarted(operationId, now, tx, amount),
	);

	return claimedItems;
}

/**
 * Returns the rows of a claim pass that was superseded before it could start
 * them. The claim token guard keeps a row another pass already recovered; the
 * attempt is refunded because it never ran, and the operation counters move
 * back to pending.
 */
export async function releaseClaimed(claims: ReadonlyArray<Pick<WorkerItem, "id" | "claimToken">>): Promise<number> {
	const byToken = new Map<string, string[]>();
	for (const claim of claims) {
		if (!claim.claimToken) continue;

		const ids = byToken.get(claim.claimToken) ?? [];
		ids.push(claim.id);
		byToken.set(claim.claimToken, ids);
	}
	if (byToken.size === 0) return 0;

	const now = new Date();
	let released = 0;
	await databaseFactory.transaction(async (tx) => {
		for (const [claimToken, ids] of byToken) {
			const rows = await tx
				.update(items)
				.set({
					status: "pending",
					attempts: sql`MAX(${items.attempts} - 1, 0)`,
					progressPercent: null,
					startedAt: null,
					...RELEASE_CLAIM,
					updatedAt: now,
				})
				.where(and(inArray(items.id, ids), eq(items.status, "running"), eq(items.claimToken, claimToken)))
				.returning({ id: items.id, operationId: items.operationId });

			released += rows.length;
			await applyOperationCounts(toOperationCounts(rows), (operationId, amount) =>
				workerOperationRepository.markJobRetried(operationId, now, tx, amount),
			);
		}
	});

	return released;
}

/** One execution's latest progress, as the pool batches them. */
export interface ProgressUpdate {
	id: string;
	progressPercent: number;
	claimToken?: string | undefined;
	operationId?: string | undefined;
}

/** The job fields a report carries; nullable columns are normalized by the batcher. */
export type ProgressReport = Pick<ProgressUpdate, "id"> & {
	claimToken?: string | null | undefined;
	operationId?: string | null | undefined;
};

/**
 * The batched form of a progress write: every entry's job and operation
 * rows move in one transaction, applied in entry order so the operation ends on
 * the same percent a sequence of single writes would leave.
 */
export async function updateProgressBatch(entries: readonly ProgressUpdate[]): Promise<void> {
	if (entries.length === 0) return;

	await databaseFactory.transaction(async (tx) => {
		// The operation row is a last-write-wins progress set: only the final
		// matched percent per operation is observable, so it is applied once
		// after the loop instead of once per entry.
		const finalPercentByOperation = new Map<string, number>();
		for (const entry of entries) {
			// The operation row follows only when this attempt still owns the job: a
			// stale handler from a force-released attempt must not move the
			// operation's percentage backwards after a newer attempt started.
			const updated = await tx
				.update(items)
				.set({ progressPercent: entry.progressPercent, updatedAt: new Date() })
				.where(and(eq(items.id, entry.id), ...(entry.claimToken ? [eq(items.claimToken, entry.claimToken)] : [])))
				.returning({ id: items.id });

			if (updated.length > 0 && entry.operationId) finalPercentByOperation.set(entry.operationId, entry.progressPercent);
		}

		for (const [operationId, progressPercent] of finalPercentByOperation) {
			await workerOperationRepository.updateProgress(operationId, progressPercent, tx);
		}
	});
}

const workerJobsLog = createLogger("WorkerJobsClaims");

/** Schedule stats written alongside the job's terminal transition. */
export interface ScheduleFold {
	workerId: string;
	execution: WorkerExecutionRecord;
}

/** Options that travel with a permanent failure beyond the raw error text. */
export interface FailOptions {
	details?: WorkerFailureDetails | undefined;
	schedule?: ScheduleFold | undefined;
	/** Called after the failure transaction commits with the pending dependents it cancelled. */
	onCancelled?: ((jobs: CancelledClaimJob[]) => void) | undefined;
}

/**
 * Record the run's schedule stats inside the terminal transaction. The nested
 * transaction is a savepoint, so a failed stats write rolls back only the stats
 * — the job outcome still commits and the hot path pays no second BEGIN/COMMIT.
 */
export async function terminalizeSchedule({ workerId, execution }: ScheduleFold): Promise<void> {
	try {
		await databaseFactory.transaction(async (tx) => await workerSchedulesRepository.updateExecution(workerId, execution, tx));
	} catch (error) {
		workerJobsLog.warn("Worker schedule update failed — task result unaffected", { workerId, error: errorMessage(error) });
	}
}

/**
 * Terminalizes a running job in one transaction: the guarded update, the
 * operation bookkeeping that follows it and the schedule stats. `complete`,
 * `retry`, `fail` and cancellation differ only in the values they write and in
 * what the operation records afterwards.
 */
async function terminalizeJob(
	job: { id: string; runnerId?: string | undefined; claimToken?: string | undefined; attempts?: number | undefined },
	values: SQLiteUpdateSetSource<typeof items>,
	afterUpdated: (updatedJob: { operationId: string | null }, tx: DatabaseTransaction, cancelledJobs: CancelledClaimJob[]) => Promise<void>,
	schedule?: ScheduleFold,
): Promise<{ terminalized: boolean; cancelledJobs: CancelledClaimJob[] }> {
	return await databaseFactory.transaction(async (tx) => {
		const cancelledJobs: CancelledClaimJob[] = [];
		const terminalized = await terminalizeRunning(tx, {
			...job,
			values,
			afterUpdated: async (updatedJob, transaction) => await afterUpdated(updatedJob, transaction, cancelledJobs),
		});
		if (terminalized && schedule) await terminalizeSchedule(schedule);

		return { terminalized, cancelledJobs };
	});
}

export async function complete(
	id: string,
	runnerId: string,
	result: string,
	claimToken?: string,
	schedule?: ScheduleFold,
): Promise<boolean> {
	const now = new Date();

	const { terminalized } = await terminalizeJob(
		{ id, runnerId, claimToken },
		{
			status: "completed",
			result,
			error: null,
			...RELEASE_CLAIM,
			progressPercent: 100,
			completedAt: now,
			updatedAt: now,
		},
		async (updatedJob, tx) => {
			if (updatedJob.operationId) {
				await workerOperationRepository.markJobFinished(updatedJob.operationId, "completed", now, tx);
			}
		},
		schedule,
	);

	return terminalized;
}

export async function retry(
	id: string,
	runnerId: string | undefined,
	runAt: Date,
	error: string,
	claimToken?: string,
	attempts?: number,
): Promise<boolean> {
	const now = new Date();

	const { terminalized } = await terminalizeJob(
		{ id, runnerId, claimToken, attempts },
		{
			status: "pending",
			runAt,
			error,
			// A retry starts fresh: stale progress/start/result from the failed
			// attempt must not show up in the admin UI while the job waits.
			progressPercent: null,
			startedAt: null,
			result: null,
			...RELEASE_CLAIM,
			updatedAt: now,
		},
		async (updatedJob, tx) => {
			if (updatedJob.operationId) await workerOperationRepository.markJobRetried(updatedJob.operationId, now, tx);
		},
	);

	return terminalized;
}

/**
 * Delayed retry of a running job requested by its own handler: the work was
 * skipped for an external condition (storage budget, memory pressure), so the
 * job goes back to the queue with a later `runAt` instead of finishing. The
 * operation counters move it from running back to pending like any retry.
 *
 * A handler has no runner/claim token, so the guard is the row id plus the
 * attempt it ran as: a force-released attempt that a newer claim already
 * replaced cannot move the newer row. Returns false when that guard lost.
 */
export async function deferRunning(id: string, attempts: number, runAt: Date, reason: string): Promise<boolean> {
	return await retry(id, undefined, runAt, reason, undefined, attempts);
}

/**
 * `details` reuses the JSON `result` column: a failed job has no handler result, and a
 * migration is not needed to give administrators the safe error code and interpolation
 * values alongside the raw diagnostic text in `error`.
 */
export async function fail(id: string, runnerId: string, error: string, claimToken?: string, options?: FailOptions): Promise<boolean> {
	const now = new Date();
	const { details, schedule, onCancelled } = options ?? {};

	const { terminalized, cancelledJobs } = await terminalizeJob(
		{ id, runnerId, claimToken },
		{
			status: "failed",
			error,
			...(details ? { result: JSON.stringify(details) } : {}),
			...RELEASE_CLAIM,
			completedAt: now,
			updatedAt: now,
		},
		async (updatedJob, tx, cancelled) => {
			if (updatedJob.operationId) {
				await workerOperationRepository.markJobFinished(updatedJob.operationId, "failed", now, tx);
			}

			cancelled.push(...(await cascadeCancel(tx, [id], now)));
		},
		schedule,
	);
	if (cancelledJobs.length > 0) onCancelled?.(cancelledJobs);

	return terminalized;
}

/** Cancels a running job and records its schedule stats in the same terminal transaction. */
export async function cancelRunningWithSchedule(id: string, claimToken: string | undefined, schedule: ScheduleFold): Promise<boolean> {
	const now = new Date();

	const { terminalized } = await terminalizeJob(
		{ id, claimToken },
		{ status: "cancelled", ...RELEASE_CLAIM, completedAt: now, updatedAt: now },
		async (updatedJob, tx) => {
			if (updatedJob.operationId) {
				await workerOperationRepository.markJobFinished(updatedJob.operationId, "cancelled", now, tx);
			}
		},
		schedule,
	);

	return terminalized;
}

/** Returns an aborted running task to the queue with its attempt counter preserved (server rescue). */
export async function requeueRunning(id: string, runnerId: string, reason: string, claimToken?: string): Promise<boolean> {
	return await retry(id, runnerId, new Date(), reason, claimToken);
}

/**
 * Pushes every still-pending job of one worker whose scheduled time is earlier
 * than `earliestRunAt` out to that time. Pacing between jobs of a serial worker
 * (trickplay's cooldown) lives here, in the schedule, so the finished job's
 * worker slot frees immediately instead of sleeping through the cooldown.
 * Jobs already scheduled later keep their time; running jobs are untouched.
 */
export async function postponePending(workerId: string, earliestRunAt: Date): Promise<number> {
	// The driver's changes count is the row count: a RETURNING clause here would
	// materialize every postponed row (16k on a real trickplay backlog) just to
	// read its length. `worker_jobs` has no triggers, so changes == matched rows.
	const result = await databaseFactory
		.getClient()
		.update(items)
		.set({ runAt: earliestRunAt, updatedAt: new Date() })
		.where(and(eq(items.workerId, workerId), eq(items.status, "pending"), lt(items.runAt, earliestRunAt)));

	return result.changes;
}

export async function recoverOrphanedRunning(options?: {
	excludeActiveIds?: string[];
	currentRunnerId?: string;
	foreignGraceMs?: number;
	onCancelled?: ((jobs: CancelledClaimJob[]) => void) | undefined;
}): Promise<number> {
	const now = new Date();
	const fiveMinutesAgo = new Date(now.getTime() - 5 * MINUTE);

	const orphanConditions = [lt(items.leaseUntil, now), and(isNull(items.leaseUntil), lte(items.startedAt, fiveMinutesAgo))];
	// Single-instance deployment: any running row owned by a different runner is
	// dead (this process is the only writer). Recovered at boot so a crash does
	// not leave jobs `running` for the whole (possibly hours) lease duration.
	if (options?.currentRunnerId) {
		const foreignGraceAgo = new Date(now.getTime() - (options.foreignGraceMs ?? 30_000));
		orphanConditions.push(
			and(isNotNull(items.runnerId), ne(items.runnerId, options.currentRunnerId), lte(items.startedAt, foreignGraceAgo)),
		);
	}

	const conditions = [eq(items.status, "running"), or(...orphanConditions)];

	if (options?.excludeActiveIds && options.excludeActiveIds.length > 0) {
		conditions.push(notInArray(items.id, options.excludeActiveIds));
	}

	const expiredRows = await selectRecoverableRows(conditions);

	if (expiredRows.length === 0) return 0;

	const outcome = await databaseFactory.transaction(async (tx) => await recoverExpiredRows(tx, expiredRows, now));
	if (outcome.cancelledJobs.length > 0) options?.onCancelled?.(outcome.cancelledJobs);

	return outcome.count;
}

/** The orphan rows matching `conditions`, read with the columns a recovery pass needs; `tx` keeps the read in a claim transaction. */
async function selectRecoverableRows(conditions: ReadonlyArray<SQL | undefined>, tx?: DatabaseTransaction) {
	return await databaseFactory
		.getClient({ tx })
		.select({ id: items.id, operationId: items.operationId, attempts: items.attempts, maxAttempts: items.maxAttempts })
		.from(items)
		.where(and(...conditions));
}

/** Requeues orphan rows with attempts left and fails the exhausted ones; returns how many rows were transitioned. */
async function recoverExpiredRows(
	tx: DatabaseTransaction,
	rows: Array<{ id: string; operationId: string | null; attempts: number; maxAttempts: number }>,
	now: Date,
): Promise<{ count: number; cancelledJobs: CancelledClaimJob[] }> {
	const retryable = rows.filter((row) => row.attempts < row.maxAttempts);
	const exhausted = rows.filter((row) => row.attempts >= row.maxAttempts);

	const retried = await recoverRetryableRows(tx, retryable, now);
	const failed = await recoverExhaustedRows(tx, exhausted, now);

	return { count: retried + failed.count, cancelledJobs: failed.cancelledJobs };
}

/** Requeue selected orphan rows, re-checking `running` so a row that completed in the meantime cannot be resurrected. */
async function recoverRetryableRows(
	tx: DatabaseTransaction,
	rows: Array<{ id: string; operationId: string | null }>,
	now: Date,
): Promise<number> {
	const updated = await updateRunningRowsChunked(
		tx,
		rows.map((row) => row.id),
		{ status: "pending", ...RELEASE_CLAIM, updatedAt: now },
	);

	const recovered = rows.filter((row) => updated.has(row.id));
	await applyOperationCounts(toOperationCounts(recovered), (operationId, amount) =>
		workerOperationRepository.markJobRetried(operationId, now, tx, amount),
	);

	return updated.size;
}

/** Fail selected orphan rows that ran out of attempts, re-checking `running` and cascading to dependents. */
async function recoverExhaustedRows(
	tx: DatabaseTransaction,
	rows: Array<{ id: string; operationId: string | null }>,
	now: Date,
): Promise<{ count: number; cancelledJobs: CancelledClaimJob[] }> {
	const updated = await updateRunningRowsChunked(
		tx,
		rows.map((row) => row.id),
		{ status: "failed", ...RELEASE_CLAIM, error: "Lease expired after maximum attempts", completedAt: now, updatedAt: now },
	);

	const failedRows = rows.filter((row) => updated.has(row.id));
	await applyOperationCounts(toOperationCounts(failedRows), (operationId, amount) =>
		workerOperationRepository.markJobFinished(operationId, "failed", now, tx, amount),
	);

	const cancelledJobs = await cascadeCancel(
		tx,
		failedRows.map((row) => row.id),
		now,
	);

	return { count: updated.size, cancelledJobs };
}

/** Guarded UPDATE per id chunk (`status = 'running'`), returning the ids actually transitioned. */
async function updateRunningRowsChunked(
	tx: DatabaseTransaction,
	ids: readonly string[],
	values: SQLiteUpdateSetSource<typeof items>,
): Promise<Set<string>> {
	const updated = new Set<string>();
	await forEachChunked(ids, async (chunkIds) => {
		const res = await tx
			.update(items)
			.set(values)
			.where(and(inArray(items.id, chunkIds), eq(items.status, "running")))
			.returning({ id: items.id });
		for (const row of res) updated.add(row.id);
	});

	return updated;
}

async function recoverExpired(
	workerId: string,
	now: Date,
	tx: DatabaseTransaction,
	excludeActiveIds: string[] | undefined,
	cancelledJobs: CancelledClaimJob[],
): Promise<void> {
	const conditions = [eq(items.workerId, workerId), eq(items.status, "running"), lt(items.leaseUntil, now)];
	// Jobs still held by this process (abort already fired, handler may hang until
	// the grace timer) must NOT be recovered and re-claimed by a parallel poll —
	// that would execute the task twice.
	if (excludeActiveIds && excludeActiveIds.length > 0) {
		conditions.push(notInArray(items.id, excludeActiveIds));
	}

	const expiredRows = await selectRecoverableRows(conditions, tx);

	if (expiredRows.length === 0) return;

	const outcome = await recoverExpiredRows(tx, expiredRows, now);
	cancelledJobs.push(...outcome.cancelledJobs);
}
