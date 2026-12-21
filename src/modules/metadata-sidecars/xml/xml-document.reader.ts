import { systemResourcesService } from "@/config/system-resources.service";
import { delay, throwIfAborted, timeoutSignal } from "@/utils/async/cancellation.utils";
import { KIB, MIB } from "@/utils/bytes/bytes.utils";
import { DomainError, errorMessage } from "@/utils/errors/domain.errors";
import { getFileLinkStats, getFileStats } from "@/utils/filesystem/file.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { clamp } from "@/utils/math/math.utils";
import { isRecord } from "@/utils/types/type.utils";

import { hasForbiddenXmlDeclaration, parseXmlDocumentInline, workerReplyDocument, type XmlDocument } from "./xml-document.parser";
import { parseXmlInPool, XML_PARSE_WORKER_TIMEOUT_MS } from "./xml-parse.pool";

export type { XmlDocument } from "./xml-document.parser";

const logger = createLogger("XmlDocumentReader");

const BYTES_PER_MB = MIB;

export const MAX_XML_DOCUMENT_BYTES = 2 * BYTES_PER_MB;

/**
 * Inline parsing stalls the event loop linearly (~55 ms per MiB measured on a
 * modern core), so 512 KiB is roughly 28 ms inline: below that the
 * pooled-worker round-trip and message clone cost more than the stall they
 * remove; above it, parsing moves to a worker thread to keep the loop
 * responsive. A slower core stalls proportionally longer on the same
 * document, so the threshold scales with the measured speed factor (the
 * compression ceilings' pattern): the worst-case inline stall stays bounded
 * on Pi-class hardware. Capped at 1 - fast hosts keep the measured value -
 * and floored at the slowest factor the boot measurement reports. More
 * documents reach the pool on a slow host; its bounded queue and the
 * per-dispatch deadline are the backpressure, and a queue that stays full
 * fails the parse instead of falling back to an inline stall.
 */
const XML_PARSE_WORKER_THRESHOLD_BYTES = 512 * KIB;
const XML_PARSE_THRESHOLD_MIN_FACTOR = 0.35;

export function resolveXmlParseWorkerThresholdBytes(speedFactor: number): number {
	return Math.round(XML_PARSE_WORKER_THRESHOLD_BYTES * clamp(speedFactor, XML_PARSE_THRESHOLD_MIN_FACTOR, 1));
}

/** How often a queue-full parse retries pool admission while it waits for capacity. */
const XML_PARSE_QUEUE_RETRY_MS = 25;

export interface ReadXmlDocumentOptions {
	/** Already-aborted or caller-owned cancellation; a caller abort is never papered over with a fallback parse. */
	readonly signal?: AbortSignal | undefined;
	readonly thresholdBytes?: number | undefined;
	/**
	 * Per-dispatch worker deadline, starting at dispatch. Also bounds how long
	 * an above-threshold parse waits for pool admission when the queue is
	 * full: waiting ends at this budget (or on caller abort) and the
	 * queue-full error is then rethrown — never an inline fallback parse.
	 */
	readonly workerTimeoutMs?: number | undefined;
	/**
	 * Transport seam for tests: replaces the pooled worker. Receives an
	 * already deadline-bound signal it must respect, and returns the
	 * untrusted worker payload, which is validated before use.
	 */
	readonly parseInWorker?: ((input: string, signal: AbortSignal) => Promise<unknown>) | undefined;
}

export function assertXmlDocumentSize(documentPath: string, sizeBytes: number | undefined): void {
	if (sizeBytes === undefined || sizeBytes <= MAX_XML_DOCUMENT_BYTES) return;

	throw new DomainError(
		"validation",
		`Sidecar document exceeds the maximum supported size of ${MAX_XML_DOCUMENT_BYTES / BYTES_PER_MB} MB: ${documentPath}`,
		{ code: "sidecar.document_too_large", params: { maxMb: MAX_XML_DOCUMENT_BYTES / BYTES_PER_MB } },
	);
}

/**
 * Reads a sidecar as text. Only a regular file is read, never a link: a library owner can leave a link to a device
 * (`/dev/zero` reports size 0 and would fill memory) or a FIFO (a read never returns), and neither is a
 * document. The read stops at the size cap whatever the reported size says. Null for anything else.
 */
export async function readSidecarText(documentPath: string): Promise<string | null> {
	const linkStats = await getFileLinkStats(documentPath);

	return await readSidecarTextFromLinkStats(documentPath, linkStats);
}

/**
 * Reads the body named by already-taken link stats. The lstat alone decides:
 * a link's own stats are never a regular file, so a link to a file, a device
 * or a FIFO is rejected without following it, and a regular file's own size
 * is the size the cap is checked against.
 */
async function readSidecarTextFromLinkStats(
	documentPath: string,
	linkStats: Awaited<ReturnType<typeof getFileLinkStats>>,
): Promise<string | null> {
	if (!linkStats?.isFile() || linkStats.size > MAX_XML_DOCUMENT_BYTES) return null;

	return await Bun.file(documentPath)
		.slice(0, MAX_XML_DOCUMENT_BYTES + 1)
		.text()
		.catch(() => null);
}

/**
 * Loads a sidecar document from disk, enforcing the size cap first. A caller
 * that already holds the body passes `content` and skips the second read; the
 * cap is still checked.
 */
export async function loadXmlDocumentFile(documentPath: string, content?: string): Promise<XmlDocument | null> {
	const input = content ?? (await loadSidecarText(documentPath));
	if (input === null) return null;

	return await readXmlDocument(input);
}

/**
 * Reads a sidecar from disk behind the size-cap throw, on the one bounded
 * lstat the read itself uses. A link still asserts the cap on its target —
 * the followed size was checked before the link was rejected — so only a
 * link pays for the extra followed stat.
 */
async function loadSidecarText(documentPath: string): Promise<string | null> {
	const linkStats = await getFileLinkStats(documentPath);
	if (linkStats?.isSymbolicLink()) {
		const targetStats = await getFileStats(documentPath);
		assertXmlDocumentSize(documentPath, targetStats?.size);
	} else {
		assertXmlDocumentSize(documentPath, linkStats?.size);
	}

	return await readSidecarTextFromLinkStats(documentPath, linkStats);
}

/** Internal worker-failure signal: caught in `readXmlDocument`, logged, and fallen back to inline parsing. */
function xmlWorkerFailure(message: string): DomainError {
	return new DomainError("internal", message, { code: "sidecar.xml_parse_worker_failed" });
}

/**
 * Parses one document in the pooled worker and resolves with its untrusted
 * reply payload, validated by the caller. Only the caller signal is passed:
 * the pool's deadline starts at dispatch, so queue wait is never charged
 * against `timeoutMs` (the pool enforces it from dispatch).
 */
function parseXmlInWorker(input: string, signal: AbortSignal | undefined, timeoutMs: number): Promise<unknown> {
	throwIfAborted(signal);

	return parseXmlInPool(input, signal, timeoutMs);
}

function isQueueFullFailure(error: unknown): boolean {
	return error instanceof DomainError && error.code === "sidecar.xml_parse_worker_queue_full";
}

function isWorkerTimeoutFailure(error: unknown): boolean {
	return error instanceof DomainError && error.code === "sidecar.xml_parse_worker_timeout";
}

function workerTimeoutFailure(cause: unknown): DomainError {
	return new DomainError("timeout", "XML parse worker timed out", { code: "sidecar.xml_parse_worker_timeout", cause });
}

/**
 * Parses above-threshold input in the pooled worker, waiting for pool
 * admission when the queue is full instead of parsing inline on the main
 * loop under exactly the overload the pool exists to absorb. Failure
 * semantics: queue-full waits (bounded by `workerTimeoutMs`, or the caller
 * signal) and then rethrows queue-full; a worker deadline rethrows as
 * timeout; a caller abort stays a cancellation. Other failures propagate
 * to `readXmlDocument`, which alone decides on the inline fallback.
 */
async function parseAboveThresholdInWorker(input: string, options: ReadXmlDocumentOptions, workerTimeoutMs: number): Promise<unknown> {
	const queueDeadlineMs = performance.now() + workerTimeoutMs;

	for (;;) {
		let attemptDeadlineSignal: AbortSignal | undefined;
		try {
			if (options.parseInWorker) {
				attemptDeadlineSignal = timeoutSignal(workerTimeoutMs, options.signal);
				return await options.parseInWorker(input, attemptDeadlineSignal);
			}

			return await parseXmlInWorker(input, options.signal, workerTimeoutMs);
		} catch (error) {
			if (options.signal?.aborted) throwIfAborted(options.signal);
			if (attemptDeadlineSignal?.aborted) throw workerTimeoutFailure(error);
			if (!isQueueFullFailure(error)) throw error;

			const remainingMs = queueDeadlineMs - performance.now();
			if (remainingMs <= 0) throw error;

			await delay(Math.min(XML_PARSE_QUEUE_RETRY_MS, remainingMs), options.signal);
		}
	}
}

/** Validates a worker reply payload; anything unexpected throws so the caller falls back to the inline parse. */
function toXmlDocumentFromWorkerResponse(payload: unknown): XmlDocument | null {
	if (!isRecord(payload)) throw xmlWorkerFailure("XML parse worker returned a malformed response");
	if (payload.ok === false) {
		const errorText = typeof payload.error === "string" && payload.error ? payload.error : "XML parse worker failed";
		throw xmlWorkerFailure(errorText);
	}
	if (payload.ok !== true) throw xmlWorkerFailure("XML parse worker returned a malformed response");

	// The pooled worker replies with a JSON string; an object document is
	// still accepted from test seams. Both are validated below.
	const document: unknown = workerReplyDocument(payload);
	if (document === null) return null;
	if (!isRecord(document)) throw xmlWorkerFailure("XML parse worker returned a malformed response");

	const values: unknown = document.values;
	if (!isRecord(values)) throw xmlWorkerFailure("XML parse worker returned a malformed response");

	return { values };
}

export async function readXmlDocument(input: string, options: ReadXmlDocumentOptions = {}): Promise<XmlDocument | null> {
	if (input.length > MAX_XML_DOCUMENT_BYTES) {
		throw new DomainError("validation", `XML document exceeds the maximum supported size of ${MAX_XML_DOCUMENT_BYTES / BYTES_PER_MB} MB`, {
			code: "sidecar.document_too_large",
			params: { maxMb: MAX_XML_DOCUMENT_BYTES / BYTES_PER_MB },
		});
	}

	const thresholdBytes = options.thresholdBytes ?? resolveXmlParseWorkerThresholdBytes(systemResourcesService.getSpeedFactor());
	if (input.length <= thresholdBytes || hasForbiddenXmlDeclaration(input)) {
		return await parseXmlDocumentInline(input);
	}

	const workerTimeoutMs = options.workerTimeoutMs ?? XML_PARSE_WORKER_TIMEOUT_MS;
	try {
		const payload = await parseAboveThresholdInWorker(input, options, workerTimeoutMs);

		return toXmlDocumentFromWorkerResponse(payload);
	} catch (error) {
		// A caller abort stays a cancellation. Overload failures — a worker
		// deadline, or queue-full after the bounded wait above — are not a cue
		// to parse inline: above-threshold documents never stall the loop.
		if (options.signal?.aborted) throwIfAborted(options.signal);
		if (isQueueFullFailure(error) || isWorkerTimeoutFailure(error)) throw error;

		logger.warn("XML parse worker failed — falling back to inline parsing", { bytes: input.length, error: errorMessage(error) });

		return await parseXmlDocumentInline(input);
	}
}
