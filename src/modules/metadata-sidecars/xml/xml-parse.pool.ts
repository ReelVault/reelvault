import { systemResourcesService } from "@/config/system-resources.service";
import { MIB } from "@/utils/bytes/bytes.utils";
import { DomainError, errorMessage } from "@/utils/errors/domain.errors";
import { isRecord } from "@/utils/types/type.utils";

import { workerReplyDocument, type XmlDocument, type XmlParseWorkerRequest, type XmlParseWorkerResult } from "./xml-document.parser";

/** A worker that never answers within this budget loses its request; the reader rethrows the timeout instead of parsing inline. */
export const XML_PARSE_WORKER_TIMEOUT_MS = 30_000;

/**
 * Directly constructed pools default to one worker: a sidecar parse is a
 * single synchronous CPU pass, and the pool's job is keeping that pass off
 * the main event loop. The production singleton derives 1-2 workers from
 * measured system capacity instead (see `getXmlParsePoolSize`).
 */
export const XML_PARSE_POOL_SIZE = 1;

/**
 * An idle worker is terminated this long after its last parse, so a one-off
 * large document does not retain a worker (~31 MiB) for the process life.
 * Continuous scans keep the worker hot; a respawn costs ~33 ms warm.
 */
export const XML_PARSE_IDLE_TIMEOUT_MS = 120_000;

/** Waiting parses beyond this many are rejected at once so the queue cannot pin large inputs in memory. */
export const XML_PARSE_MAX_QUEUED_REQUESTS = 16;

/**
 * Dispatches one request may get before a worker error settles it: the first
 * crash retries it on a fresh worker, a second one reports the failure. A
 * document that keeps killing workers is not retried forever.
 */
export const XML_PARSE_MAX_ATTEMPTS = 2;

/**
 * Queued input text (characters) beyond this budget is rejected at once, in
 * addition to the count cap: 16 waiting near-cap documents would otherwise
 * pin up to 32 MiB of input in the main heap. ASCII NFO text measures one
 * character per byte, so the length is the retained-text budget.
 */
export const XML_PARSE_MAX_QUEUED_BYTES = 8 * MIB;

/** The transport seam for tests: the slice of `Worker` the pool actually drives. */
export interface XmlParseWorkerHandle {
	postMessage(message: XmlParseWorkerRequest): void;
	terminate(): void;
	ref?: (() => void) | undefined;
	unref?: (() => void) | undefined;
	addEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
	addEventListener(type: "error", listener: (event: ErrorEvent) => void): void;
}

export interface XmlParsePoolOptions {
	readonly createWorker?: (() => XmlParseWorkerHandle) | undefined;
	readonly poolSize?: number | undefined;
	readonly maxQueuedRequests?: number | undefined;
	readonly maxQueuedBytes?: number | undefined;
	readonly timeoutMs?: number | undefined;
	readonly idleTimeoutMs?: number | undefined;
}

function workerFailure(message: string): DomainError {
	return new DomainError("internal", message, { code: "sidecar.xml_parse_worker_failed" });
}

function workerTimeoutFailure(): DomainError {
	return new DomainError("timeout", "XML parse worker timed out", { code: "sidecar.xml_parse_worker_timeout" });
}

function queueFullFailure(): DomainError {
	return new DomainError("internal", "XML parse worker queue is full", { code: "sidecar.xml_parse_worker_queue_full" });
}

function poolTerminatedFailure(): DomainError {
	return new DomainError("internal", "XML parse pool was terminated", { code: "sidecar.xml_parse_worker_terminated" });
}

/**
 * Builds the typed result from a worker reply already matched to its request
 * id; undefined when malformed. The real worker replies with a JSON string
 * (`json`); an object `document` is still accepted so test workers need not
 * serialize. Either way the document shape is re-validated here — the string
 * is untrusted exactly like the object was.
 */
function toParseResult(payload: Record<string, unknown>): XmlParseWorkerResult | undefined {
	if (payload.ok === false) {
		const error = typeof payload.error === "string" && payload.error ? payload.error : "XML parse worker failed";

		return { ok: false, error };
	}
	if (payload.ok !== true) return undefined;

	const document: unknown = workerReplyDocument(payload);
	if (document === null) return { ok: true, document: null };
	if (!isRecord(document)) return undefined;

	const values: unknown = document.values;
	if (!isRecord(values)) return undefined;

	const parsed: XmlDocument = { values };

	return { ok: true, document: parsed };
}

function createDefaultWorker(): XmlParseWorkerHandle {
	return new Worker(new URL("./xml-parse.worker.ts", import.meta.url).href, { name: "xml-parse" });
}

interface PendingParseRequest {
	readonly id: number;
	/** Kept until the request settles: a crashed worker retries it from this text. */
	input: string;
	/** Characters this request currently charges against the queued byte budget; 0 once dispatched or dequeued. */
	queuedChars: number;
	readonly timeoutMs: number;
	readonly resolve: (result: XmlParseWorkerResult) => void;
	readonly reject: (error: unknown) => void;
	readonly signal: AbortSignal | undefined;
	onAbort: (() => void) | null;
	timer: ReturnType<typeof setTimeout> | null;
	slot: WorkerSlot | null;
	/** Dispatches so far; a worker error retries until {@link XML_PARSE_MAX_ATTEMPTS}. */
	attempts: number;
	settled: boolean;
}

interface WorkerSlot {
	readonly worker: XmlParseWorkerHandle;
	busyWith: PendingParseRequest | null;
	terminated: boolean;
	idleTimer: ReturnType<typeof setTimeout> | null;
}

/**
 * Lazily spawned parse workers, terminated after `idleTimeoutMs` without a
 * parse so an idle pool retains no worker. One request runs per worker; the
 * rest wait in a queue bounded by both count and queued input bytes. A
 * request's deadline starts when it is dispatched to a worker, so queue
 * wait never consumes the parse budget (a caller abort still cancels a
 * queued request immediately). A worker `error` event retires that worker
 * and retries its request on a fresh one while attempts remain; the waiting
 * queue is kept, so one crash never pushes every waiting caller onto the
 * inline fallback. A single request timing out or aborting terminates only
 * its own worker and queued requests move on.
 */
export class XmlParsePool {
	private readonly createWorker: () => XmlParseWorkerHandle;
	private readonly poolSize: number;
	private readonly maxQueuedRequests: number;
	private readonly maxQueuedBytes: number;
	private readonly timeoutMs: number;
	private readonly idleTimeoutMs: number;
	private readonly slots: WorkerSlot[] = [];
	private queue: PendingParseRequest[] = [];
	private queuedBytes = 0;
	private nextId = 0;

	constructor(options: XmlParsePoolOptions = {}) {
		this.createWorker = options.createWorker ?? createDefaultWorker;
		this.poolSize = options.poolSize ?? XML_PARSE_POOL_SIZE;
		this.maxQueuedRequests = options.maxQueuedRequests ?? XML_PARSE_MAX_QUEUED_REQUESTS;
		this.maxQueuedBytes = options.maxQueuedBytes ?? XML_PARSE_MAX_QUEUED_BYTES;
		this.timeoutMs = options.timeoutMs ?? XML_PARSE_WORKER_TIMEOUT_MS;
		this.idleTimeoutMs = options.idleTimeoutMs ?? XML_PARSE_IDLE_TIMEOUT_MS;
	}

	parse(input: string, signal?: AbortSignal, timeoutMs?: number): Promise<XmlParseWorkerResult> {
		if (signal?.aborted) {
			return Promise.reject(signal.reason instanceof Error ? signal.reason : workerFailure("XML parse was aborted"));
		}

		const canDispatchNow = this.slots.some((slot) => slot.busyWith === null) || this.slots.length < this.poolSize;
		if (!canDispatchNow && this.queue.length >= this.maxQueuedRequests) return Promise.reject(queueFullFailure());
		if (!canDispatchNow && this.queuedBytes + input.length > this.maxQueuedBytes) return Promise.reject(queueFullFailure());

		const id = ++this.nextId;

		return new Promise<XmlParseWorkerResult>((resolve, reject) => {
			const request: PendingParseRequest = {
				id,
				input,
				queuedChars: input.length,
				timeoutMs: timeoutMs ?? this.timeoutMs,
				resolve,
				reject,
				signal,
				onAbort: null,
				timer: null,
				slot: null,
				attempts: 0,
				settled: false,
			};
			request.onAbort = () => {
				/* signal is set whenever onAbort is registered */
				if (signal) this.expireRequest(request, signal.reason instanceof Error ? signal.reason : workerFailure("XML parse was aborted"));
			};
			signal?.addEventListener("abort", request.onAbort, { once: true });
			this.queue.push(request);
			this.queuedBytes += request.queuedChars;
			if (signal?.aborted)
				this.expireRequest(request, signal.reason instanceof Error ? signal.reason : workerFailure("XML parse was aborted"));
			this.dispatch();
		});
	}

	/** Rejects every pending request and terminates every worker. The pool stays usable: the next parse spawns afresh. */
	terminate(): void {
		const queued = this.takeQueuedRequests();
		const inFlight = this.inFlightRequests();
		for (const slot of this.slots.splice(0)) this.terminateSlot(slot);

		const failure = poolTerminatedFailure();
		for (const request of [...inFlight, ...queued]) this.rejectRequest(request, failure);
	}

	private createSlot(): WorkerSlot {
		const worker = this.createWorker();
		// An idle worker must not hold the process open; dispatch re-refs it while busy.
		worker.unref?.();
		const slot: WorkerSlot = { worker, busyWith: null, terminated: false, idleTimer: null };
		worker.addEventListener("message", (event) => this.onWorkerMessage(slot, event));
		worker.addEventListener("error", (event) => this.onWorkerError(slot, event));
		this.slots.push(slot);

		return slot;
	}

	private dispatch(): void {
		while (this.queue.length > 0) {
			let slot = this.slots.find((candidate) => candidate.busyWith === null);
			if (!slot && this.slots.length < this.poolSize) {
				try {
					slot = this.createSlot();
				} catch (error) {
					this.rejectAllPending(workerFailure(errorMessage(error)));

					return;
				}
			}
			if (!slot) return;

			const request = this.queue.shift();
			if (!request) return;

			// Leaving the queue: stop charging the byte budget and start the
			// deadline now — queue wait is not parse time.
			this.queuedBytes -= request.queuedChars;
			request.queuedChars = 0;
			request.timer = setTimeout(() => this.expireRequest(request, workerTimeoutFailure()), request.timeoutMs);
			request.timer.unref();

			request.slot = slot;
			slot.busyWith = request;
			this.clearIdleTimer(slot);
			slot.worker.ref?.();
			request.attempts += 1;
			try {
				const message: XmlParseWorkerRequest = { id: request.id, input: request.input };
				const post = slot.worker.postMessage.bind(slot.worker);
				post(message);
			} catch (error) {
				this.failSlot(slot, workerFailure(errorMessage(error)));

				return;
			}
		}
	}

	private onWorkerMessage(slot: WorkerSlot, event: MessageEvent<unknown>): void {
		if (slot.terminated) return;

		const request = slot.busyWith;
		if (!request) return;

		const payload: unknown = event.data;
		if (!isRecord(payload) || payload.id !== request.id) return;

		const result = toParseResult(payload);
		slot.busyWith = null;
		slot.worker.unref?.();
		if (!result) {
			this.terminateSlot(slot);
			this.rejectRequest(request, workerFailure("XML parse worker returned a malformed response"));
			this.dispatch();

			return;
		}

		if (this.finishRequest(request)) request.resolve(result);
		this.dispatch();
		this.scheduleIdleTermination(slot);
	}

	private scheduleIdleTermination(slot: WorkerSlot): void {
		this.clearIdleTimer(slot);
		if (slot.terminated || slot.busyWith !== null) return;

		slot.idleTimer = setTimeout(() => this.terminateIdleSlot(slot), this.idleTimeoutMs);
		slot.idleTimer.unref();
	}

	private terminateIdleSlot(slot: WorkerSlot): void {
		slot.idleTimer = null;
		if (slot.terminated) return;
		if (slot.busyWith !== null) return;
		if (this.queue.length > 0) {
			this.dispatch();
			this.scheduleIdleTermination(slot);

			return;
		}

		this.terminateSlot(slot);
	}

	private clearIdleTimer(slot: WorkerSlot): void {
		if (!slot.idleTimer) return;

		clearTimeout(slot.idleTimer);
		slot.idleTimer = null;
	}

	private onWorkerError(slot: WorkerSlot, event: ErrorEvent): void {
		this.failSlot(slot, workerFailure(event.message || "XML parse worker failed"));
	}

	/**
	 * A dead worker retires its slot and its in-flight request is retried on a
	 * fresh worker while attempts remain; the waiting queue is kept and keeps
	 * draining. Rejecting the queue here pushed every waiting caller onto the
	 * inline fallback in one synchronous burst right when the pool was loaded.
	 */
	private failSlot(slot: WorkerSlot, failure: DomainError): void {
		if (slot.terminated) return;

		const inFlight = slot.busyWith;
		this.terminateSlot(slot);
		if (inFlight) this.retryOrReject(inFlight, failure);
		this.dispatch();
	}

	private retryOrReject(request: PendingParseRequest, failure: DomainError): void {
		if (request.attempts >= XML_PARSE_MAX_ATTEMPTS || request.input.length === 0) {
			this.rejectRequest(request, failure);

			return;
		}

		// Back in the queue: the deadline restarts on the next dispatch (queue
		// wait is not parse time) and the text charges the byte budget again.
		if (request.timer) {
			clearTimeout(request.timer);
			request.timer = null;
		}
		request.slot = null;
		request.queuedChars = request.input.length;
		this.queuedBytes += request.queuedChars;
		this.queue.unshift(request);
	}

	private rejectAllPending(failure: DomainError): void {
		const queued = this.takeQueuedRequests();
		const inFlight = this.inFlightRequests();
		for (const request of [...inFlight, ...queued]) this.rejectRequest(request, failure);
	}

	private takeQueuedRequests(): PendingParseRequest[] {
		const queued = this.queue;
		this.queue = [];
		this.queuedBytes = 0;

		return queued;
	}

	private inFlightRequests(): PendingParseRequest[] {
		const inFlight: PendingParseRequest[] = [];
		for (const slot of this.slots) {
			if (slot.busyWith) inFlight.push(slot.busyWith);
		}

		return inFlight;
	}

	private expireRequest(request: PendingParseRequest, error: unknown): void {
		if (request.settled) return;

		const slot = request.slot;
		if (slot === null) {
			this.removeFromQueue(request);
			this.rejectRequest(request, error);

			return;
		}

		// The worker is stuck on this request alone: retire it and let the queue move to a fresh one.
		this.rejectRequest(request, error);
		this.terminateSlot(slot);
		this.dispatch();
	}

	private rejectRequest(request: PendingParseRequest, error: unknown): void {
		if (this.finishRequest(request)) request.reject(error);
	}

	private finishRequest(request: PendingParseRequest): boolean {
		if (request.settled) return false;

		request.settled = true;
		request.input = "";
		if (request.timer) clearTimeout(request.timer);
		if (request.signal && request.onAbort) request.signal.removeEventListener("abort", request.onAbort);

		return true;
	}

	private removeFromQueue(request: PendingParseRequest): void {
		const index = this.queue.indexOf(request);
		if (index === -1) return;

		this.queue.splice(index, 1);
		this.queuedBytes -= request.queuedChars;
		request.queuedChars = 0;
	}

	private terminateSlot(slot: WorkerSlot): void {
		if (slot.terminated) return;

		slot.terminated = true;
		slot.busyWith = null;
		this.clearIdleTimer(slot);
		this.removeFromSlot(slot);
		slot.worker.terminate();
	}

	private removeFromSlot(slot: WorkerSlot): void {
		const index = this.slots.indexOf(slot);
		if (index !== -1) this.slots.splice(index, 1);
	}
}

let xmlParsePool: XmlParsePool | undefined;

/** The production pool, sized on first use from measured capacity (1-2 workers). */
function getXmlParsePool(): XmlParsePool {
	xmlParsePool ??= new XmlParsePool({ poolSize: systemResourcesService.getXmlParsePoolSize() });

	return xmlParsePool;
}

export function parseXmlInPool(input: string, signal?: AbortSignal, timeoutMs?: number): Promise<XmlParseWorkerResult> {
	return getXmlParsePool().parse(input, signal, timeoutMs);
}

/** Shutdown seam for the composition root: rejects pending parses and terminates every pooled worker. */
export function terminateXmlParsePool(): void {
	xmlParsePool?.terminate();
}
