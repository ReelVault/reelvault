import { CancellationError, throwIfAborted } from "@/utils/async/cancellation.utils";
import { DomainError } from "@/utils/errors/domain.errors";

import type { LogBundleWorkerResponse } from "./log-bundle.types";

/**
 * Compresses the collected log entries off the request thread. A client that
 * disconnects terminates the worker instead of waiting for the deflate pass.
 * Entries are built solely for this call: their buffers transfer to the worker
 * and detach in the caller, so they must not be reused afterwards.
 */
export async function zipLogEntries(entries: Record<string, Uint8Array>, signal?: AbortSignal): Promise<Uint8Array> {
	throwIfAborted(signal);

	const transfer: ArrayBuffer[] = [];
	const seen = new Set<ArrayBuffer>();
	for (const bytes of Object.values(entries)) {
		const buffer = bytes.buffer;
		if (buffer instanceof ArrayBuffer && !seen.has(buffer)) {
			seen.add(buffer);
			transfer.push(buffer);
		}
	}

	const worker = new Worker(new URL("./log-bundle.worker.ts", import.meta.url).href, { name: "log-bundle" });
	try {
		return await new Promise<Uint8Array>((resolve, reject) => {
			let settled = false;
			const settle = (complete: () => void): void => {
				if (settled) return;

				settled = true;
				signal?.removeEventListener("abort", onAbort);
				worker.terminate();
				complete();
			};
			function onAbort(): void {
				settle(() => reject(signal?.reason instanceof CancellationError ? signal.reason : new CancellationError()));
			}

			worker.addEventListener("message", (event: MessageEvent<LogBundleWorkerResponse>) => {
				if (event.data.error) {
					settle(() => reject(new DomainError("internal", "Log bundle compression failed", { code: "logs.bundle_compression_failed" })));

					return;
				}

				const data = event.data.data;
				if (data) settle(() => resolve(data));
			});
			worker.addEventListener("error", (event: ErrorEvent) => {
				settle(() =>
					reject(
						new DomainError("internal", event.message || "Log bundle compression worker failed", {
							code: "logs.bundle_compression_failed",
						}),
					),
				);
			});

			signal?.addEventListener("abort", onAbort, { once: true });
			const post = worker.postMessage.bind(worker);
			post(entries, transfer);
		});
	} finally {
		worker.terminate();
	}
}
