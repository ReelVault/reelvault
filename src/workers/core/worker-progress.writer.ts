import { type ProgressReport, type ProgressUpdate, updateProgressBatch } from "@/repositories/workers/worker-jobs/claims.writer";
import { detach } from "@/utils/async/promise.utils";

/** Bounds how long a progress report waits for company. Matches the per-execution write throttle. */
const PROGRESS_FLUSH_WINDOW_MS = 1_000;
/** Upper bound on one batch: a full batch flushes at once instead of growing the transaction. */
const PROGRESS_BATCH_MAX_SIZE = 256;

export interface ProgressBatchingOptions {
	flushWindowMs?: number | undefined;
	maxSize?: number | undefined;
}

type BatchErrorReporter = (message: string, error: unknown, context: { entryCount: number }) => void;

/**
 * Coalesces progress reports from every running execution into one write
 * transaction per flush window. Handlers report per processed item, and each
 * report used to be its own `BEGIN ... UPDATE job ... UPDATE operation ...
 * COMMIT`; one batch keeps the same per-job values (the last report wins, in
 * report order) with a single commit.
 *
 * A failed batch is reported and dropped: progress is advisory, the next
 * report of the same execution re-enters the batch, and a terminal outcome
 * carries the authoritative counters.
 */
export class WorkerProgressBatcher {
	private readonly reportError: BatchErrorReporter;
	private readonly flushWindowMs: number;
	private readonly maxSize: number;
	private readonly pending = new Map<string, ProgressUpdate>();
	/** Serializes flushes so a later report for the same job never commits before an earlier one. */
	private tail: Promise<void> = Promise.resolve();
	private timer?: Timer | undefined;

	constructor(reportError: BatchErrorReporter, options: ProgressBatchingOptions = {}) {
		this.reportError = reportError;
		this.flushWindowMs = options.flushWindowMs ?? PROGRESS_FLUSH_WINDOW_MS;
		this.maxSize = options.maxSize ?? PROGRESS_BATCH_MAX_SIZE;
	}

	enqueue(report: ProgressReport, progressPercent: number): void {
		// One entry per job, kept at its LAST report position: re-inserting after
		// a delete preserves report order across jobs, so the operation ends on
		// the same percent a sequence of single writes would leave.
		this.pending.delete(report.id);
		this.pending.set(report.id, {
			id: report.id,
			progressPercent,
			claimToken: report.claimToken ?? undefined,
			operationId: report.operationId ?? undefined,
		});

		if (this.pending.size >= this.maxSize) {
			detach(this.flush());

			return;
		}
		if (this.timer) return;

		this.timer = setTimeout(() => {
			this.timer = undefined;
			detach(this.flush());
		}, this.flushWindowMs);
		this.timer.unref();
	}

	/** Writes every pending report; resolves after all earlier flushes too. Never rejects. */
	async flush(): Promise<void> {
		this.clearTimer();
		// Snapshot now: a report enqueued after this call belongs to the next
		// flush, so `maxSize` bounds one batch and ordering stays report order.
		const entries = [...this.pending.values()];
		this.pending.clear();
		const previous = this.tail;
		this.tail = (async () => {
			await previous;
			if (entries.length === 0) return;

			try {
				await updateProgressBatch(entries);
			} catch (error) {
				this.reportError("Worker progress batch could not persist", error, { entryCount: entries.length });
			}
		})();
		await this.tail;
	}

	/** Reports not yet written; zero after an awaited flush. */
	get pendingCount(): number {
		return this.pending.size;
	}

	private clearTimer(): void {
		if (!this.timer) return;

		clearTimeout(this.timer);
		this.timer = undefined;
	}
}
