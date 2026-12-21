import { type CensusSnapshotRequest, type CensusSnapshotResponse, readCensusSnapshot } from "./recommendation-census.snapshot.utils";

/** `postMessage` with `Reflect.apply` keeps the worker signature; the transfer list moves the built arrays instead of cloning them. */
function post(response: CensusSnapshotResponse, transfer: ArrayBuffer[]): void {
	Reflect.apply(globalThis.postMessage, globalThis, [response, transfer]);
}

/**
 * The snapshot read, JSON parse and feature builders are one long synchronous
 * pass, so they run in this worker thread while boot continues. Any failure is
 * a miss, exactly like an inline read; the parent falls back to the synchronous
 * path only when the worker itself fails.
 */
globalThis.addEventListener("message", (event: MessageEvent<CensusSnapshotRequest>) => {
	const payload = readCensusSnapshot(event.data.path);
	if (!payload) {
		post(null, []);

		return;
	}

	const transfer = [
		payload.documentFrequency.kindCodes.buffer,
		payload.documentFrequency.counts.buffer,
		payload.keywordConcentration.concentrations.buffer,
		payload.keywordConcentration.sortedIndex.buffer,
	].filter((buffer): buffer is ArrayBuffer => buffer instanceof ArrayBuffer);
	post(payload, transfer);
});
