import type { SQLiteUpdateSetSource } from "drizzle-orm/sqlite-core";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import type { CancelledClaimJob, WorkerFailureDetails } from "@/repositories/workers/worker-jobs.types";
import { applyOperationCounts, type items, RELEASE_CLAIM } from "@/repositories/workers/worker-jobs.utils";
import { workerOperationRepository } from "@/repositories/workers/worker-operation/worker-operation.repository";
import { errorMessage } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";

import { cascadeCancel, terminalizeRunning } from "./cancellation.writer";
import { complete, fail, type FailOptions, type ScheduleFold, terminalizeSchedule } from "./claims.writer";

/** One terminal outcome queued by the pool. The operation id and kind are the batch key. */
export type TerminalBatchEntry =
	| {
			kind: "completed";
			id: string;
			operationId: string;
			runnerId: string;
			claimToken?: string | undefined;
			result: string;
			now: Date;
			schedule?: ScheduleFold | undefined;
	  }
	| {
			kind: "failed";
			id: string;
			operationId: string;
			runnerId: string;
			claimToken?: string | undefined;
			error: string;
			details?: WorkerFailureDetails | undefined;
			now: Date;
			schedule?: ScheduleFold | undefined;
	  };

interface TransitionedEntry {
	entry: TerminalBatchEntry;
	operationId: string | null;
}

const workerJobsLog = createLogger("WorkerTerminalBatch");

/** The exact values `complete`/`fail` would write for this entry. */
function terminalValues(entry: TerminalBatchEntry): SQLiteUpdateSetSource<typeof items> {
	if (entry.kind === "completed") {
		return {
			status: "completed",
			result: entry.result,
			error: null,
			...RELEASE_CLAIM,
			progressPercent: 100,
			completedAt: entry.now,
			updatedAt: entry.now,
		};
	}

	const { details, now } = entry;

	return {
		status: "failed",
		error: entry.error,
		...(details ? { result: JSON.stringify(details) } : {}),
		...RELEASE_CLAIM,
		completedAt: now,
		updatedAt: now,
	};
}

/** Guard-updates every row and keeps the rows that actually transitioned. */
async function transitionEntries(
	tx: DatabaseTransaction,
	entries: readonly TerminalBatchEntry[],
	transitioned: TransitionedEntry[],
	failedIds: string[],
): Promise<void> {
	for (const entry of entries) {
		const collect = (updatedJob: { operationId: string | null }): Promise<void> => {
			transitioned.push({ entry, operationId: updatedJob.operationId });
			if (entry.kind === "failed") failedIds.push(entry.id);

			return Promise.resolve();
		};
		const changed = await terminalizeRunning(tx, {
			id: entry.id,
			runnerId: entry.runnerId,
			claimToken: entry.claimToken,
			values: terminalValues(entry),
			afterUpdated: collect,
		});
		if (!changed) workerJobsLog.warn("Worker terminal batch entry lost its claim race", { jobId: entry.id });
	}
}

/** Folds one counter update per operation and status, reusing the single-job counter SQL. */
async function foldCounters(tx: DatabaseTransaction, transitioned: readonly TransitionedEntry[], now: Date): Promise<void> {
	const completedCounts = new Map<string, number>();
	const failedCounts = new Map<string, number>();
	for (const { entry, operationId } of transitioned) {
		if (!operationId) continue;
		const counts = entry.kind === "completed" ? completedCounts : failedCounts;
		counts.set(operationId, (counts.get(operationId) ?? 0) + 1);
	}

	await applyOperationCounts(completedCounts, (operationId, amount) =>
		workerOperationRepository.markJobFinished(operationId, "completed", now, tx, amount),
	);
	await applyOperationCounts(failedCounts, (operationId, amount) =>
		workerOperationRepository.markJobFinished(operationId, "failed", now, tx, amount),
	);
}

/** One transaction: guarded row writes, schedule savepoints, counters, then dependent cascades. */
async function commitBatch(tx: DatabaseTransaction, entries: readonly TerminalBatchEntry[]): Promise<CancelledClaimJob[]> {
	const transitioned: TransitionedEntry[] = [];
	const failedIds: string[] = [];
	await transitionEntries(tx, entries, transitioned, failedIds);

	// All entries of a batch are commits in order, so the last execution of a
	// worker is its current stats. One savepoint per worker, not one per job.
	const lastScheduleByWorker = new Map<string, ScheduleFold>();
	for (const { entry } of transitioned) {
		if (entry.schedule) lastScheduleByWorker.set(entry.schedule.workerId, entry.schedule);
	}
	for (const schedule of lastScheduleByWorker.values()) await terminalizeSchedule(schedule);

	const now = new Date();
	await foldCounters(tx, transitioned, now);
	if (failedIds.length === 0) return [];

	return await cascadeCancel(tx, failedIds, now);
}

/** Re-runs one queued outcome through the original single-job path after a batch fails. */
async function terminalizeOne(entry: TerminalBatchEntry, onCancelled?: (jobs: CancelledClaimJob[]) => void): Promise<void> {
	if (entry.kind === "completed") {
		await complete(entry.id, entry.runnerId, entry.result, entry.claimToken, entry.schedule);

		return;
	}

	const options: FailOptions = { details: entry.details, schedule: entry.schedule, onCancelled };
	await fail(entry.id, entry.runnerId, entry.error, entry.claimToken, options);
}

/**
 * A bad row rolls the whole batch back; every entry is then retried on its own
 * transaction. Returns the entries whose single-job write also failed — their
 * rows stay `running`, so the caller must surface or retry them instead of
 * treating the batch as persisted.
 */
async function fallback(
	entries: readonly TerminalBatchEntry[],
	onCancelled?: (jobs: CancelledClaimJob[]) => void,
): Promise<TerminalBatchEntry[]> {
	const failed: TerminalBatchEntry[] = [];
	for (const entry of entries) {
		try {
			await terminalizeOne(entry, onCancelled);
		} catch (error) {
			failed.push(entry);
			workerJobsLog.error("Worker terminal batch fallback could not terminalize a job", error, {
				jobId: entry.id,
				operationId: entry.operationId,
			});
		}
	}

	return failed;
}

/**
 * Commits a group of terminal job outcomes in one transaction. Each row keeps
 * its guarded `UPDATE ... RETURNING`, so a lost claim race and the stored
 * per-job result stay observable; the shared operation counter is folded once
 * per status with the same `markJobFinished` the single-job path uses.
 *
 * Returns the entries that could not be persisted even by the per-job fallback
 * (empty when every outcome landed). The caller owns retrying those entries;
 * re-running an already-terminal one is a guarded no-op.
 */
export async function terminalizeBatch(
	entries: readonly TerminalBatchEntry[],
	onCancelled?: (jobs: CancelledClaimJob[]) => void,
): Promise<TerminalBatchEntry[]> {
	if (entries.length === 0) return [];

	try {
		const cancelledJobs = await databaseFactory.transaction(async (tx) => await commitBatch(tx, entries));
		if (cancelledJobs.length > 0) onCancelled?.(cancelledJobs);

		return [];
	} catch (error) {
		workerJobsLog.warn("Worker terminal batch rolled back, terminalizing its jobs one by one", {
			jobCount: entries.length,
			error: errorMessage(error),
		});

		return await fallback(entries, onCancelled);
	}
}
