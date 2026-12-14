import { type TerminalBatchEntry, terminalizeBatch } from "@/repositories/workers/worker-jobs/terminal-batch.writer";
import { detach } from "@/utils/async/promise.utils";
import { unprimeCancelledMetadataRefreshes } from "@/workers/utils/metadata-refresh-cancel.utils";

/** Bounds how long a terminal outcome may wait for its batch to fill. */
const TERMINAL_FLUSH_WINDOW_MS = 25;
/** First delay before re-flushing a batch that could not be persisted; doubles per failure. */
const TERMINAL_RETRY_BASE_MS = 1_000;
/** Upper bound for the terminal batch retry delay. */
const TERMINAL_RETRY_MAX_MS = 30_000;
/** Consecutive persistence failures after which a batch waits for the next explicit flush instead of a timer. */
const TERMINAL_MAX_RETRY_ATTEMPTS = 3;

interface BatchingOptions {
	maxSize?: number | undefined;
	flushWindowMs?: number | undefined;
}

type BatchErrorReporter = (message: string, error: unknown, context: { jobCount: number }) => void;

/**
 * Holds terminal outcomes until a batch fills, the last live job of the
 * operation releases its slot, the flush window elapses, or shutdown drains
 * them. One batch is one operation and one terminal kind, so a cancel or
 * requeue never shares its transaction with a completion.
 *
 * Outcomes the database could not persist are never dropped: they return to
 * the pending set with a backoff retry, and `pendingCount` stays above zero
 * so `drain()` can refuse to report a clean shutdown over them.
 */
export class WorkerTerminalBatcher {
	private readonly reportError: BatchErrorReporter;
	private readonly maxSize: number;
	private readonly flushWindowMs: number;
	private readonly pending = new Map<string, TerminalBatchEntry[]>();
	private readonly timers = new Map<string, Timer>();
	private readonly flushes = new Set<Promise<void>>();
	private readonly retryAttempts = new Map<string, number>();

	constructor(reportError: BatchErrorReporter, options: BatchingOptions = {}) {
		this.reportError = reportError;
		this.maxSize = options.maxSize ?? 32;
		this.flushWindowMs = options.flushWindowMs ?? TERMINAL_FLUSH_WINDOW_MS;
	}

	enqueue(entry: TerminalBatchEntry): void {
		const key = `${entry.operationId}:${entry.kind}`;
		const batch = this.pending.get(key) ?? [];
		batch.push(entry);
		this.pending.set(key, batch);

		if (batch.length >= this.maxSize) {
			detach(this.flushKeys([key]));

			return;
		}
		if (this.timers.has(key)) return;

		const timer = setTimeout(() => detach(this.flushKeys([key])), this.flushWindowMs);
		timer.unref();
		this.timers.set(key, timer);
	}

	/** Flushes one operation's batches, or every pending batch when no id is given. */
	async flush(operationId?: string): Promise<void> {
		const prefix = operationId ? `${operationId}:` : undefined;
		const keys = [...this.pending.keys()].filter((key) => !prefix || key.startsWith(prefix));
		await this.flushKeys(keys);
	}

	get activeFlushes(): ReadonlySet<Promise<void>> {
		return this.flushes;
	}

	/** Terminal outcomes not yet persisted; nonzero after a drain means the drain must fail. */
	get pendingCount(): number {
		let count = 0;
		for (const entries of this.pending.values()) count += entries.length;

		return count;
	}

	/** The flush owns its errors so it can be detached and awaited on shutdown. */
	private flushKeys(keys: readonly string[]): Promise<void> {
		const batches: Array<{ key: string; entries: TerminalBatchEntry[] }> = [];
		for (const key of keys) {
			const timer = this.timers.get(key);
			if (timer) {
				clearTimeout(timer);
				this.timers.delete(key);
			}
			const entries = this.pending.get(key);
			if (!entries || entries.length === 0) continue;

			this.pending.delete(key);
			batches.push({ key, entries });
		}
		if (batches.length === 0) return Promise.resolve();

		let flush: Promise<void> = Promise.resolve();
		flush = (async () => {
			try {
				for (const { key, entries } of batches) {
					let failed: TerminalBatchEntry[] = entries;
					let failureError: unknown;
					try {
						failed = await terminalizeBatch(entries, unprimeCancelledMetadataRefreshes);
					} catch (error) {
						failureError = error;
					}

					if (failed.length === 0) {
						this.retryAttempts.delete(key);
						continue;
					}

					this.reportError(
						"Worker terminal batch could not persist every outcome",
						failureError ?? new Error(`${failed.length} of ${entries.length} outcomes were not persisted`),
						{ jobCount: failed.length },
					);
					this.requeueFailed(key, failed);
				}
			} finally {
				this.flushes.delete(flush);
			}
		})();
		this.flushes.add(flush);

		return flush;
	}

	/** Returns unpersisted outcomes ahead of newer arrivals for the same batch and arms a backoff retry. */
	private requeueFailed(key: string, failed: readonly TerminalBatchEntry[]): void {
		const current = this.pending.get(key) ?? [];
		this.pending.set(key, [...failed, ...current]);

		const attempts = (this.retryAttempts.get(key) ?? 0) + 1;
		this.retryAttempts.set(key, attempts);

		const timer = this.timers.get(key);
		if (timer) {
			clearTimeout(timer);
			this.timers.delete(key);
		}
		if (attempts > TERMINAL_MAX_RETRY_ATTEMPTS) return;

		const delayMs = Math.min(TERMINAL_RETRY_BASE_MS * 2 ** (attempts - 1), TERMINAL_RETRY_MAX_MS);
		const retryTimer = setTimeout(() => detach(this.flushKeys([key])), delayMs);
		retryTimer.unref();
		this.timers.set(key, retryTimer);
	}
}
