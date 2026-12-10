import { zipSync } from "fflate";
import type { LogBundleWorkerResponse } from "./log-bundle.types";

/** `postMessage` with `Reflect.apply` keeps the one-argument worker signature. */
function post(response: LogBundleWorkerResponse): void {
	Reflect.apply(globalThis.postMessage, globalThis, [response]);
}

/**
 * Compression runs in a worker thread: `zipSync` on a 64 MiB bundle would hold
 * the request thread (HTTP, WebSocket, playback) for the whole deflate pass.
 */
globalThis.addEventListener("message", (event: MessageEvent<Record<string, Uint8Array>>) => {
	try {
		// blocks: ok — zipSync runs in this worker thread, so the main event loop never waits for it
		post({ data: zipSync(event.data, { level: 3 }) });
	} catch (error) {
		post({ error: error instanceof Error ? error.message : "Log bundle compression failed" });
	}
});
