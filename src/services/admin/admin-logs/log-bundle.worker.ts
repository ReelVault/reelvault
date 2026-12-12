import { zipSync } from "fflate";
import type { LogBundleWorkerResponse } from "./log-bundle.types";

/** `postMessage` with `Reflect.apply` keeps the worker signature; the transfer list moves the zip buffer back instead of cloning it. */
function post(response: LogBundleWorkerResponse, transfer?: ArrayBuffer[]): void {
	Reflect.apply(globalThis.postMessage, globalThis, transfer ? [response, transfer] : [response]);
}

/**
 * Compression runs in a worker thread: `zipSync` on a 64 MiB bundle would hold
 * the request thread (HTTP, WebSocket, playback) for the whole deflate pass.
 */
globalThis.addEventListener("message", (event: MessageEvent<Record<string, Uint8Array>>) => {
	try {
		// blocks: ok — zipSync runs in this worker thread, so the main event loop never waits for it
		const data = zipSync(event.data, { level: 3 });
		post({ data }, data.buffer instanceof ArrayBuffer ? [data.buffer] : []);
	} catch (error) {
		post({ error: error instanceof Error ? error.message : "Log bundle compression failed" });
	}
});
