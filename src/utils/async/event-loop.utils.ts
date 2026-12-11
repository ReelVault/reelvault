import { sleep } from "bun";

/**
 * Hands the event loop back once `sliceMs` of synchronous work has passed since the
 * last hand-back. SQLite reads and writes are synchronous, so the longest slice of
 * work, not the total, is what an HTTP request waits behind. Call the returned
 * function between units of work; it costs one clock read while the slice has room.
 * A zero slice yields on every call.
 *
 * It waits 1 ms rather than 0: a zero wait lets a client that sends one request at a
 * time through once per slice, while 1 ms lets it run freely.
 */
export function createLoopYielder(sliceMs: number): () => Promise<void> {
	let sliceStartedAt = performance.now();

	return async () => {
		if (performance.now() - sliceStartedAt < sliceMs) return;

		await sleep(1);
		sliceStartedAt = performance.now();
	};
}

/** Slice length for background sweeps: short enough that a request waits for one query, not for a whole sweep. */
export const BACKGROUND_SLICE_MS = 8;
