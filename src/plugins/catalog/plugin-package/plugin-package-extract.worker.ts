import { detach } from "@/utils/async/promise.utils";
import { DomainError, errorMessage } from "@/utils/errors/domain.errors";

import { extractArchive } from "./extract.extractor";
import type {
	PluginPackageExtractMessage,
	PluginPackageExtractRequest,
	PluginPackageExtractResponse,
} from "./plugin-package-extract.types";

/** Worker-thread `postMessage`; `Reflect.apply` keeps the one-argument worker signature. */
function post(response: PluginPackageExtractResponse): void {
	Reflect.apply(globalThis.postMessage, globalThis, [response]);
}

// The parent also terminates this worker on abort; this only stops the
// extraction loop cooperatively between chunks when the message lands first.
const abortController = new AbortController();

async function handleExtraction(request: PluginPackageExtractRequest): Promise<void> {
	try {
		await extractArchive(request.archivePath, request.workRoot, request.maxUncompressedBytes, abortController.signal);
		post({ ok: true });
	} catch (error) {
		if (error instanceof DomainError) {
			post({
				ok: false,
				category: error.category,
				code: error.code,
				message: error.message,
				params: error.params,
			});

			return;
		}

		post({
			ok: false,
			category: "internal",
			code: "plugin.archive_extract_failed",
			message: errorMessage(error),
		});
	}
}

/**
 * Extraction runs in a worker thread: zip/tar writers are synchronous and a
 * 512 MB package would otherwise freeze HTTP, WebSocket and playback work for
 * the whole install.
 */
globalThis.addEventListener("message", (event: MessageEvent<PluginPackageExtractMessage>) => {
	if ("abort" in event.data) {
		abortController.abort();

		return;
	}

	detach(handleExtraction(event.data));
});
