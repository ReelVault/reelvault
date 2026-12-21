import type { WorkerItem } from "@/repositories/workers/worker-jobs.types";
import type { ProgressBatchingOptions } from "@/workers/core/worker-progress.writer";

/** Why a running execution was aborted — decides whether the task is requeued, cancelled or retried. */
export type ExecutionAbortReason = "cancel" | "rescue" | "shutdown" | "timeout";

/** One running handler and the state the pool keeps for it. */
export interface ActiveExecution {
	workerId: string;
	/** The claimed row — used to finalize the DB state if the handler ignores its abort. */
	item: WorkerItem;
	controller: AbortController;
	timeoutTimer?: Timer | undefined;
	graceTimer?: Timer | undefined;
	startedAt: number;
	promise: Promise<void>;
	/** Why the execution was aborted; undefined while it runs normally. */
	abortReason?: ExecutionAbortReason | undefined;
	/** Last time updateProgress actually hit the database (throttle window anchor). */
	lastProgressWriteAt?: number | undefined;
	/** Floored percent of the last progress write; an unchanged percent skips the write entirely. */
	lastProgressPercent?: number | undefined;
}

/** Batch limits of the pool, injectable so tests can verify both without waiting. */
export interface BatchingOptions {
	maxSize?: number | undefined;
	flushWindowMs?: number | undefined;
	progress?: ProgressBatchingOptions | undefined;
}
