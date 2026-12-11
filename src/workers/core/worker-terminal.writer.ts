import { type TerminalBatchEntry, terminalizeBatch } from "@/repositories/workers/worker-jobs/terminal-batch.writer";
import { detach } from "@/utils/async/promise.utils";

/** Bounds how long a terminal outcome may wait for its batch to fill. */
const TERMINAL_FLUSH_WINDOW_MS = 25;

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
 */
export class WorkerTerminalBatcher {
	private readonly reportError: BatchErrorReporter;
	private readonly maxSize: number;
	private readonly flushWindowMs: number;
	private readonly pending = new Map<string, TerminalBatchEntry[]>();
	private readonly timers = new Map<string, Timer>();
	private readonly flushes = new Set<Promise<void>>();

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

	/** The flush owns its errors so it can be detached and awaited on shutdown. */
	private flushKeys(keys: readonly string[]): Promise<void> {
		const batches: TerminalBatchEntry[][] = [];
		for (const key of keys) {
			const timer = this.timers.get(key);
			if (timer) {
				clearTimeout(timer);
				this.timers.delete(key);
			}
			const entries = this.pending.get(key);
			if (!entries || entries.length === 0) continue;

			this.pending.delete(key);
			batches.push(entries);
		}
		if (batches.length === 0) return Promise.resolve();

		let flush: Promise<void> = Promise.resolve();
		flush = (async () => {
			try {
				for (const entries of batches) {
					try {
						await terminalizeBatch(entries);
					} catch (error) {
						this.reportError("Worker terminal batch failed", error, { jobCount: entries.length });
					}
				}
			} finally {
				this.flushes.delete(flush);
			}
		})();
		this.flushes.add(flush);

		return flush;
	}
}
