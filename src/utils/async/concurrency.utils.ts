/**
 * Per-key serialisation — callers with the same key run one after another in arrival order,
 * different keys still run concurrently. A failed section never blocks the ones queued behind it.
 * Use one key for a global lock (e.g. a single shared resource).
 */
export class KeyedMutex {
	private readonly tails = new Map<string, Promise<void>>();

	async runExclusive<T>(key: string, fn: () => Promise<T>): Promise<T> {
		const previous = this.tails.get(key);
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		// No queued tail: the gate itself is the tail, so the run starts without
		// waiting on (or allocating) a resolved placeholder and swallow chain.
		const tail = previous === undefined ? gate : this.chain(previous, gate);
		this.tails.set(key, tail);

		if (previous !== undefined) await swallow(previous);
		try {
			return await fn();
		} finally {
			release();
			if (this.tails.get(key) === tail) this.tails.delete(key);
		}
	}

	private async chain(previous: Promise<void>, gate: Promise<void>): Promise<void> {
		// awaits: sequential — the previous holder settles before this gate opens
		await swallow(previous);
		await gate;
	}

	/**
	 * Drops the queued tail for `key` (e.g. the keyed resource ended): callers
	 * that already captured the tail still settle in order, while the next
	 * caller starts immediately instead of waiting on it.
	 */
	forget(key: string): void {
		this.tails.delete(key);
	}
}

/** A failed earlier section must not skip or reject every later section. */
async function swallow(promise: Promise<void>): Promise<void> {
	try {
		await promise;
	} catch {
		// Intentionally ignored — the previous holder's failure is not ours.
	}
}
