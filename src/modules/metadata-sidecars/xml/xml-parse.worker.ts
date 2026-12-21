import { detach } from "@/utils/async/promise.utils";
import { errorMessage } from "@/utils/errors/domain.errors";

import { parseXmlDocumentInline, type XmlParseWorkerRequest, type XmlParseWorkerResponse } from "./xml-document.parser";

/** `postMessage` with `Reflect.apply` keeps the one-argument worker signature. */
function post(response: XmlParseWorkerResponse): void {
	Reflect.apply(globalThis.postMessage, globalThis, [response]);
}

/**
 * The synchronous parse runs in this worker thread, so a near-cap document
 * cannot stall the main event loop. It handles its own errors and reports
 * them in the reply; the parent falls back to inline parsing on failure.
 * One worker serves many requests, each answered under its own id.
 */
async function handle(request: XmlParseWorkerRequest): Promise<void> {
	try {
		const document = await parseXmlDocumentInline(request.input);
		post({ id: request.id, ok: true, json: document === null ? null : JSON.stringify(document) });
	} catch (error) {
		post({ id: request.id, ok: false, error: errorMessage(error) });
	}
}

globalThis.addEventListener("message", (event: MessageEvent<XmlParseWorkerRequest>) => {
	detach(handle(event.data));
});
