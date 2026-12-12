import { sleep } from "bun";

export interface LoopYielderOptions {
	/** Items between clock checks: the clock is read only on every Nth call. Default 1. */
	checkEvery?: number | undefined;
	/**
	 * Yield wait once the slice is spent. `"timer"` (the default) waits 1 ms, which
	 * reaches socket poll within one slice at ~1 ms per yield. `"turn"` waits 0 ms:
	 * measured on Bun 1.4.5 (`micro: event-loop yield primitives`) it reaches poll
	 * within about two slices at ~0 ms per yield, which suits high-cadence loops
	 * where a 1 ms wait per 2 ms slice would dominate the wall clock.
	 */
	primitive?: "timer" | "turn" | undefined;
}

/**
 * Hands the event loop back once `sliceMs` of synchronous work has passed since the
 * last hand-back. SQLite reads and writes are synchronous, so the longest slice of
 * work, not the total, is what an HTTP request waits behind. Call the returned
 * function between units of work; it reads the clock only every `checkEvery` calls.
 * A zero slice yields on every clock check.
 *
 * The timer wait is 1 ms rather than 0: a zero wait lets a client that sends one
 * request at a time through once per slice, while 1 ms lets it run freely. The
 * zero wait (`"turn"`) is kept for slices checked many times per pass, where the
 * slice itself — not the wait — bounds the stall.
 *
 * The returned function resolves to `undefined` synchronously while the slice has
 * room and returns a promise only when it actually waits, so per-item callers
 * hand back with `const pending = yieldLoop(); if (pending) await pending;`
 * instead of paying a microtask (and a promise per item) on every row.
 */
export function createLoopYielder(sliceMs: number, options: LoopYielderOptions = {}): () => Promise<void> | undefined {
	const checkEvery = Math.max(1, Math.floor(options.checkEvery ?? 1));
	const waitMs = options.primitive === "turn" ? 0 : 1;
	let sliceStartedAt = performance.now();
	let itemsSinceCheck = 0;

	return () => {
		itemsSinceCheck++;
		if (itemsSinceCheck < checkEvery) return;
		itemsSinceCheck = 0;
		if (performance.now() - sliceStartedAt < sliceMs) return;

		return (async () => {
			await sleep(waitMs);
			sliceStartedAt = performance.now();
		})();
	};
}
