import { Writable } from "node:stream";

/** How long a coalesced log batch may wait before it is written out. */
const LOG_COALESCE_FLUSH_MS = 2;
/**
 * Most bytes `pending` may hold while the target is stalled; lines beyond it
 * are dropped. Holding `_write`'s callback until the batch flushes instead
 * would serialize writes to one line per target write and defeat the
 * coalescing, so the bound lives on the buffer both entry points share.
 */
const MAX_PENDING_BYTES = 1024 * 1024;

/**
 * A log target. A file stream offers `flush()` to reach the disk; Bun's
 * `process.stdout` carries a boolean `flush` instead, which must not be called.
 */
type LogTarget = Writable & { flush?: (() => Promise<void>) | boolean };

/**
 * Batches log lines into one target write per flush window. Per-line writes
 * cost a libuv request each; at request-log volume that event-loop churn shows
 * up as throughput loss. Lines are accepted immediately and written as one
 * buffer in arrival order; in the normal path the pending buffer is bounded by
 * the flush cadence, and during a target stall by `MAX_PENDING_BYTES`, beyond
 * which lines drop rather than grow without bound.
 *
 * A failed target disables this sink instead of erroring the process: logging
 * must never take the server down when the disk is full or the console pipe closes.
 */
export class CoalescingStream extends Writable {
	private readonly target: LogTarget;
	private pending: Uint8Array[] = [];
	private pendingBytes = 0;
	private timer: ReturnType<typeof setTimeout> | undefined;
	private flushing = false;
	private failed = false;
	private finalCallback: ((error?: Error | null) => void) | undefined;
	private drainWaiters: Array<() => void> = [];
	private readonly onTargetError = (error: unknown): void => {
		this.fail(error);
	};

	constructor(target: LogTarget) {
		super();
		this.target = target;
		this.target.on("error", this.onTargetError);
		this.on("error", () => {
			this.failed = true;
		});
	}

	/** Hands every line accepted so far to the target. Process exit cannot wait for the flush timer, so shutdown awaits this first. */
	drain(): Promise<void> {
		return new Promise<void>((resolve) => {
			this.drainWaiters.push(resolve);
			this.flush();
			this.settleDrain();
		}).then(async () => {
			if (!this.failed && typeof this.target.flush === "function") await this.target.flush();
		});
	}

	override _write(chunk: Buffer | string, encoding: BufferEncoding, callback: (error?: Error | null) => void): void {
		if (!this.failed) {
			const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
			if (this.pendingBytes + buffer.length <= MAX_PENDING_BYTES) {
				this.pending.push(buffer);
				this.pendingBytes += buffer.length;
				this.scheduleFlush();
			}
		}

		callback();
	}

	/**
	 * Queues an already-encoded line without going through `Writable.write`.
	 * The access logger encodes each line once and hands the same bytes to
	 * every sink, so the per-sink `Buffer.from` and stream bookkeeping are pure
	 * overhead. Ordering and the flush window are identical to `_write`.
	 */
	writeLine(line: Uint8Array): void {
		if (this.failed || this.destroyed || this.writableEnded || this.finalCallback) return;
		if (this.pendingBytes + line.length > MAX_PENDING_BYTES) return;

		this.pending.push(line);
		this.pendingBytes += line.length;
		this.scheduleFlush();
	}

	override _final(callback: (error?: Error | null) => void): void {
		if (this.failed) {
			callback();

			return;
		}

		this.finalCallback = callback;
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}

		this.flush();
	}

	override _destroy(error: Error | null, callback: (error?: Error | null) => void): void {
		if (this.timer) {
			clearTimeout(this.timer);
			this.timer = undefined;
		}
		this.target.off("error", this.onTargetError);
		callback(error);
	}

	private scheduleFlush(): void {
		if (this.failed || this.timer || this.flushing || this.finalCallback) return;

		this.timer = setTimeout(() => {
			this.timer = undefined;
			this.flush();
		}, LOG_COALESCE_FLUSH_MS);
		this.timer.unref();
	}

	private flush(): void {
		if (this.failed || this.flushing) return;

		if (this.pending.length === 0) {
			this.finishTarget();
			this.settleDrain();

			return;
		}

		const batch = this.pending.length === 1 ? this.pending[0] : Buffer.concat(this.pending);
		this.pending = [];
		this.pendingBytes = 0;
		this.flushing = true;

		this.target.write(batch, (error) => {
			if (this.failed) return;
			this.flushing = false;
			if (error) {
				this.fail(error);

				return;
			}

			if (this.pending.length > 0) this.scheduleFlush();
			else this.finishTarget();
			this.settleDrain();
		});
	}

	private fail(error: unknown): void {
		if (this.failed) return;

		this.failed = true;
		this.pending = [];
		this.pendingBytes = 0;
		this.flushing = false;
		console.error("[logger] log target failed; disabling sink:", error);
		const final = this.finalCallback;
		this.finalCallback = undefined;
		final?.();
		this.settleDrain();
	}

	/** Resolves drain waiters once nothing is pending and no write is in flight. */
	private settleDrain(): void {
		if (!this.failed && (this.flushing || this.pending.length > 0)) return;

		const waiters = this.drainWaiters;
		this.drainWaiters = [];
		for (const resolve of waiters) resolve();
	}

	/** Ends the target once nothing is pending and no write is in flight. */
	private finishTarget(): void {
		if (!this.finalCallback || this.flushing || this.failed) return;

		const callback = this.finalCallback;
		this.finalCallback = undefined;
		this.target.end(callback);
	}
}
