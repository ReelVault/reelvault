import type { LogBundleWorkerResponse } from "./log-bundle.types";

/**
 * Deflate level for the native zip writer, measured on the log and diagnostics
 * corpora: 2-6 tie on archive size, while 7+ cost 35-100% more time for under
 * 1% smaller output. 6 is the default of that band.
 */
const ZIP_LEVEL = 6;

/** `postMessage` with `Reflect.apply` keeps the worker signature; the transfer list moves the zip buffer back instead of cloning it. */
function post(response: LogBundleWorkerResponse, transfer?: ArrayBuffer[]): void {
	Reflect.apply(globalThis.postMessage, globalThis, transfer ? [response, transfer] : [response]);
}

/**
 * Fire-and-forget marker for the compression promise. The shared `detach` is not
 * imported: its module also builds the app logger, and loading that graph into
 * this per-download worker costs about 40 ms of startup.
 */
function detach(_compression: Promise<unknown>): void {
	// Detached intentionally: compress() owns its errors.
}

/**
 * Compression runs in a worker thread: zipping a 64 MiB bundle would hold the
 * request thread (HTTP, WebSocket, playback) for the whole deflate pass. The
 * native `Bun.Archive` writer deflates on multiple threads.
 */
async function compress(entries: Record<string, Uint8Array>): Promise<void> {
	try {
		const data = await new Bun.Archive(entries, { format: "zip", level: ZIP_LEVEL }).bytes();
		post({ data }, [data.buffer]);
	} catch (error) {
		post({ error: error instanceof Error ? error.message : "Log bundle compression failed" });
	}
}

globalThis.addEventListener("message", (event: MessageEvent<Record<string, Uint8Array>>) => {
	detach(compress(event.data));
});
