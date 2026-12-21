import { afterEach, describe, expect, test } from "bun:test";

import { DomainError } from "@/utils/errors/domain.errors";

import type { XmlDocument, XmlParseWorkerRequest } from "./xml-document.parser";
import { XmlParsePool, type XmlParsePoolOptions, type XmlParseWorkerHandle } from "./xml-parse.pool";

class FakeXmlParseWorker implements XmlParseWorkerHandle {
	readonly requests: XmlParseWorkerRequest[] = [];
	terminated = false;
	private readonly messageListeners: Array<(event: MessageEvent<unknown>) => void> = [];
	private readonly errorListeners: Array<(event: ErrorEvent) => void> = [];

	postMessage(message: XmlParseWorkerRequest): void {
		this.requests.push(message);
	}

	terminate(): void {
		this.terminated = true;
	}

	addEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
	addEventListener(type: "error", listener: (event: ErrorEvent) => void): void;
	addEventListener(type: "message" | "error", listener: ((event: MessageEvent<unknown>) => void) | ((event: ErrorEvent) => void)): void {
		if (type === "message") {
			this.messageListeners.push((event) => {
				Reflect.apply(listener, undefined, [event]);
			});

			return;
		}
		this.errorListeners.push((event) => {
			Reflect.apply(listener, undefined, [event]);
		});
	}

	reply(payload: unknown): void {
		const event = new MessageEvent("message", { data: payload });
		for (const listener of this.messageListeners) listener(event);
	}

	replyToLastRequest(document: XmlDocument | null): void {
		const request = this.requests.at(-1);
		if (!request) throw new Error("fake worker has no request to answer");

		this.reply({ id: request.id, ok: true, document });
	}

	replyJsonToLastRequest(json: string | null): void {
		const request = this.requests.at(-1);
		if (!request) throw new Error("fake worker has no request to answer");

		this.reply({ id: request.id, ok: true, json });
	}

	failWorker(message: string): void {
		const event = new ErrorEvent("error", { message });
		for (const listener of this.errorListeners) listener(event);
	}
}

const pools: XmlParsePool[] = [];

function createPool(options: Omit<XmlParsePoolOptions, "createWorker"> = {}): { pool: XmlParsePool; workers: FakeXmlParseWorker[] } {
	const workers: FakeXmlParseWorker[] = [];
	const pool = new XmlParsePool({
		...options,
		poolSize: options.poolSize ?? 1,
		createWorker: () => {
			const worker = new FakeXmlParseWorker();
			workers.push(worker);

			return worker;
		},
	});
	pools.push(pool);

	return { pool, workers };
}

function workerAt(workers: FakeXmlParseWorker[], index: number): FakeXmlParseWorker {
	const worker = workers[index];
	if (!worker) throw new Error(`pool spawned no worker at index ${index}`);

	return worker;
}

afterEach(() => {
	for (const pool of pools) pool.terminate();
	pools.length = 0;
});

describe("XmlParsePool", () => {
	test("answers concurrent parses from one worker, matching replies by id", async () => {
		const { pool, workers } = createPool({ timeoutMs: 5_000 });

		const first = pool.parse("<movie><title>One</title></movie>");
		const second = pool.parse("<movie><title>Two</title></movie>");
		const third = pool.parse("<movie><title>Three</title></movie>");
		const worker = workerAt(workers, 0);

		worker.reply({ id: 999, ok: true, document: { values: { movie: { title: "Wrong" } } } });
		worker.replyToLastRequest({ values: { movie: { title: "One" } } });
		await expect(first).resolves.toEqual({ ok: true, document: { values: { movie: { title: "One" } } } });

		worker.replyToLastRequest({ values: { movie: { title: "Two" } } });
		await expect(second).resolves.toEqual({ ok: true, document: { values: { movie: { title: "Two" } } } });

		worker.replyToLastRequest({ values: { movie: { title: "Three" } } });
		await expect(third).resolves.toEqual({ ok: true, document: { values: { movie: { title: "Three" } } } });
		expect(workers).toHaveLength(1);
	});

	test("a queued parse aborted by its caller leaves the occupying and following parses intact", async () => {
		const { pool, workers } = createPool({ timeoutMs: 5_000 });
		const abortError = new DomainError("timeout", "caller gave up", { code: "client.closed_request" });
		const controller = new AbortController();

		const occupying = pool.parse("<movie><title>Occupying</title></movie>");
		const aborted = pool.parse("<movie><title>Aborted</title></movie>", controller.signal);
		const following = pool.parse("<movie><title>Following</title></movie>");
		const worker = workerAt(workers, 0);

		controller.abort(abortError);
		await expect(aborted).rejects.toBe(abortError);
		expect(worker.terminated).toBe(false);

		worker.replyToLastRequest({ values: { movie: { title: "Occupying" } } });
		await expect(occupying).resolves.toEqual({ ok: true, document: { values: { movie: { title: "Occupying" } } } });

		worker.replyToLastRequest({ values: { movie: { title: "Following" } } });
		await expect(following).resolves.toEqual({ ok: true, document: { values: { movie: { title: "Following" } } } });
	});

	test("a parse expiring in flight retires its worker and queued parses continue on a fresh worker", async () => {
		const { pool, workers } = createPool({ timeoutMs: 5_000 });
		const abortError = new DomainError("timeout", "caller gave up", { code: "client.closed_request" });
		const controller = new AbortController();

		const expiring = pool.parse("<movie><title>Expiring</title></movie>", controller.signal);
		const queued = pool.parse("<movie><title>Queued</title></movie>");
		const firstWorker = workerAt(workers, 0);

		controller.abort(abortError);
		await expect(expiring).rejects.toBe(abortError);
		expect(firstWorker.terminated).toBe(true);

		workerAt(workers, 1).replyToLastRequest({ values: { movie: { title: "Queued" } } });
		await expect(queued).resolves.toEqual({ ok: true, document: { values: { movie: { title: "Queued" } } } });
	});

	test("a parse exceeding the pool timeout rejects with the timeout code and retires its worker", async () => {
		const { pool, workers } = createPool({ timeoutMs: 20 });

		await expect(pool.parse("<movie><title>Slow</title></movie>")).rejects.toMatchObject({
			category: "timeout",
			code: "sidecar.xml_parse_worker_timeout",
		});
		expect(workers[0]?.terminated).toBe(true);
	});

	test("a queued parse waiting past its budget still parses once dispatched within the budget", async () => {
		const { pool, workers } = createPool({ timeoutMs: 5_000 });

		const occupying = pool.parse("<movie><title>Holder</title></movie>", undefined, 5_000);
		const queued = pool.parse("<movie><title>Behind</title></movie>", undefined, 60);
		const worker = workerAt(workers, 0);

		// The queued parse waits ~200 ms behind the occupying one — over its
		// own 60 ms budget, which only starts when it is dispatched below.
		await Bun.sleep(200);
		worker.replyToLastRequest({ values: { movie: { title: "Holder" } } });
		await expect(occupying).resolves.toEqual({ ok: true, document: { values: { movie: { title: "Holder" } } } });

		worker.replyToLastRequest({ values: { movie: { title: "Behind" } } });
		await expect(queued).resolves.toEqual({ ok: true, document: { values: { movie: { title: "Behind" } } } });
	});
});

describe("XmlParsePool failures", () => {
	test("a worker error retries the in-flight parse and leaves the queued parses to drain on the fresh worker", async () => {
		const { pool, workers } = createPool({ timeoutMs: 5_000 });

		const inFlight = pool.parse("<movie><title>First</title></movie>");
		const queued = pool.parse("<movie><title>Second</title></movie>");
		const firstWorker = workerAt(workers, 0);

		firstWorker.failWorker("worker exploded");
		expect(firstWorker.terminated).toBe(true);

		// The in-flight request is retried first on the replacement worker.
		const secondWorker = workerAt(workers, 1);
		secondWorker.replyToLastRequest({ values: { movie: { title: "First" } } });
		await expect(inFlight).resolves.toEqual({ ok: true, document: { values: { movie: { title: "First" } } } });

		secondWorker.replyToLastRequest({ values: { movie: { title: "Second" } } });
		await expect(queued).resolves.toEqual({ ok: true, document: { values: { movie: { title: "Second" } } } });
	});

	test("a request that keeps crashing workers is rejected after its bounded attempts", async () => {
		const { pool, workers } = createPool({ timeoutMs: 5_000 });

		const doomed = pool.parse("<movie><title>Doomed</title></movie>");
		workerAt(workers, 0).failWorker("worker exploded");
		workerAt(workers, 1).failWorker("worker exploded");

		await expect(doomed).rejects.toMatchObject({ category: "internal", code: "sidecar.xml_parse_worker_failed" });
		expect(workers).toHaveLength(2);

		const next = pool.parse("<movie><title>Next</title></movie>");
		workerAt(workers, 2).replyToLastRequest({ values: { movie: { title: "Next" } } });
		await expect(next).resolves.toEqual({ ok: true, document: { values: { movie: { title: "Next" } } } });
	});

	test("terminate rejects pending parses, terminates the worker and the next parse spawns a fresh one", async () => {
		const { pool, workers } = createPool({ timeoutMs: 5_000 });

		const inFlight = pool.parse("<movie><title>Pending</title></movie>");
		const queued = pool.parse("<movie><title>Waiting</title></movie>");

		pool.terminate();

		await expect(inFlight).rejects.toMatchObject({ category: "internal", code: "sidecar.xml_parse_worker_terminated" });
		await expect(queued).rejects.toMatchObject({ category: "internal", code: "sidecar.xml_parse_worker_terminated" });
		expect(workers[0]?.terminated).toBe(true);

		const next = pool.parse("<movie><title>After</title></movie>");
		workerAt(workers, 1).replyToLastRequest({ values: { movie: { title: "After" } } });
		await expect(next).resolves.toEqual({ ok: true, document: { values: { movie: { title: "After" } } } });
	});

	test("a full queue rejects the overflowing parse while the queued parse still completes", async () => {
		const { pool, workers } = createPool({ timeoutMs: 5_000, maxQueuedRequests: 1 });

		const occupying = pool.parse("<movie><title>Occupying</title></movie>");
		const queued = pool.parse("<movie><title>Queued</title></movie>");
		const overflowing = pool.parse("<movie><title>Overflowing</title></movie>");

		await expect(overflowing).rejects.toMatchObject({ category: "internal", code: "sidecar.xml_parse_worker_queue_full" });

		const worker = workerAt(workers, 0);
		worker.replyToLastRequest({ values: { movie: { title: "Occupying" } } });
		await expect(occupying).resolves.toEqual({ ok: true, document: { values: { movie: { title: "Occupying" } } } });

		worker.replyToLastRequest({ values: { movie: { title: "Queued" } } });
		await expect(queued).resolves.toEqual({ ok: true, document: { values: { movie: { title: "Queued" } } } });
	});
});

describe("XmlParsePool queue budget", () => {
	test("a parse that would exceed the queued byte budget is rejected while earlier parses complete", async () => {
		const { pool, workers } = createPool({ timeoutMs: 5_000, maxQueuedBytes: 24 });

		const occupying = pool.parse("o".repeat(10));
		const queued = pool.parse("q".repeat(20));
		const overflowing = pool.parse("x".repeat(20));

		await expect(overflowing).rejects.toMatchObject({ category: "internal", code: "sidecar.xml_parse_worker_queue_full" });

		const worker = workerAt(workers, 0);
		worker.replyToLastRequest({ values: { movie: { title: "Alpha" } } });
		await expect(occupying).resolves.toEqual({ ok: true, document: { values: { movie: { title: "Alpha" } } } });

		worker.replyToLastRequest({ values: { movie: { title: "Beta" } } });
		await expect(queued).resolves.toEqual({ ok: true, document: { values: { movie: { title: "Beta" } } } });
	});

	test("a dispatched parse's input leaves the queued byte budget for the next queued parse", async () => {
		const { pool, workers } = createPool({ timeoutMs: 5_000, maxQueuedBytes: 24 });

		// The first parse is dispatched at once, so its 20 characters no
		// longer charge the budget: the second 20-character parse queues.
		const inFlight = pool.parse("a".repeat(20));
		const queued = pool.parse("b".repeat(20));
		const overflowing = pool.parse("c".repeat(20));

		await expect(overflowing).rejects.toMatchObject({ category: "internal", code: "sidecar.xml_parse_worker_queue_full" });

		const worker = workerAt(workers, 0);
		worker.replyToLastRequest({ values: { movie: { title: "Gamma" } } });
		await expect(inFlight).resolves.toEqual({ ok: true, document: { values: { movie: { title: "Gamma" } } } });

		worker.replyToLastRequest({ values: { movie: { title: "Delta" } } });
		await expect(queued).resolves.toEqual({ ok: true, document: { values: { movie: { title: "Delta" } } } });
	});
});

describe("XmlParsePool JSON replies", () => {
	test("a JSON-string worker reply resolves to the parsed document, and a null JSON document resolves as null", async () => {
		const { pool, workers } = createPool({ timeoutMs: 5_000 });
		const worker = () => workerAt(workers, 0);

		const first = pool.parse("<movie><title>Json</title></movie>");
		worker().replyJsonToLastRequest(JSON.stringify({ values: { movie: { title: "Json" } } }));
		await expect(first).resolves.toEqual({ ok: true, document: { values: { movie: { title: "Json" } } } });

		const second = pool.parse("<movie><title>None</title></movie>");
		worker().replyJsonToLastRequest(null);
		await expect(second).resolves.toEqual({ ok: true, document: null });
	});

	test("a worker reply that is not valid JSON rejects as a malformed response and retires the worker", async () => {
		const { pool, workers } = createPool({ timeoutMs: 5_000 });

		const pending = pool.parse("<movie><title>Broken</title></movie>");
		workerAt(workers, 0).replyJsonToLastRequest("{not json");

		await expect(pending).rejects.toMatchObject({ category: "internal", code: "sidecar.xml_parse_worker_failed" });
		expect(workers[0]?.terminated).toBe(true);
	});
});

describe("XmlParsePool idle termination", () => {
	test("a worker idle past the idle timeout is terminated and the next parse spawns a fresh worker", async () => {
		const { pool, workers } = createPool({ timeoutMs: 5_000, idleTimeoutMs: 20 });

		const first = pool.parse("<movie><title>First</title></movie>");
		workerAt(workers, 0).replyToLastRequest({ values: { movie: { title: "First" } } });
		await expect(first).resolves.toEqual({ ok: true, document: { values: { movie: { title: "First" } } } });

		await Bun.sleep(150);
		expect(workers[0]?.terminated).toBe(true);

		const next = pool.parse("<movie><title>Next</title></movie>");
		workerAt(workers, 1).replyToLastRequest({ values: { movie: { title: "Next" } } });
		await expect(next).resolves.toEqual({ ok: true, document: { values: { movie: { title: "Next" } } } });
		expect(workers).toHaveLength(2);
	});

	test("a parse dispatched before the idle timeout completes on the same worker past the timeout", async () => {
		const { pool, workers } = createPool({ timeoutMs: 5_000, idleTimeoutMs: 20 });

		const first = pool.parse("<movie><title>First</title></movie>");
		const worker = workerAt(workers, 0);
		worker.replyToLastRequest({ values: { movie: { title: "First" } } });
		await expect(first).resolves.toEqual({ ok: true, document: { values: { movie: { title: "First" } } } });

		const second = pool.parse("<movie><title>Second</title></movie>");
		await Bun.sleep(150);
		expect(worker.terminated).toBe(false);

		worker.replyToLastRequest({ values: { movie: { title: "Second" } } });
		await expect(second).resolves.toEqual({ ok: true, document: { values: { movie: { title: "Second" } } } });
		expect(workers).toHaveLength(1);
	});

	test("queued parses drain on the same worker past the idle timeout", async () => {
		const { pool, workers } = createPool({ timeoutMs: 5_000, idleTimeoutMs: 20 });

		const occupying = pool.parse("<movie><title>Occupying</title></movie>");
		const queued = pool.parse("<movie><title>Queued</title></movie>");
		const worker = workerAt(workers, 0);

		await Bun.sleep(150);
		expect(worker.terminated).toBe(false);

		worker.replyToLastRequest({ values: { movie: { title: "Occupying" } } });
		await expect(occupying).resolves.toEqual({ ok: true, document: { values: { movie: { title: "Occupying" } } } });

		worker.replyToLastRequest({ values: { movie: { title: "Queued" } } });
		await expect(queued).resolves.toEqual({ ok: true, document: { values: { movie: { title: "Queued" } } } });
		expect(workers).toHaveLength(1);
	});

	test("terminate with the idle timer pending spawns no worker and the next parse respawns", async () => {
		const { pool, workers } = createPool({ timeoutMs: 5_000, idleTimeoutMs: 20 });

		const first = pool.parse("<movie><title>First</title></movie>");
		workerAt(workers, 0).replyToLastRequest({ values: { movie: { title: "First" } } });
		await expect(first).resolves.toEqual({ ok: true, document: { values: { movie: { title: "First" } } } });

		pool.terminate();
		expect(workers[0]?.terminated).toBe(true);

		await Bun.sleep(150);
		expect(workers).toHaveLength(1);

		const next = pool.parse("<movie><title>Next</title></movie>");
		workerAt(workers, 1).replyToLastRequest({ values: { movie: { title: "Next" } } });
		await expect(next).resolves.toEqual({ ok: true, document: { values: { movie: { title: "Next" } } } });
	});
});

describe("XmlParsePool worker failure replies", () => {
	test("a worker failure reply resolves as a failed result and the worker serves the next parse", async () => {
		const { pool, workers } = createPool({ timeoutMs: 5_000 });

		const failed = pool.parse("<movie><title>Broken</title></movie>");
		const worker = workerAt(workers, 0);
		const request = worker.requests[0];
		if (!request) throw new Error("fake worker has no request to answer");

		worker.reply({ id: request.id, ok: false, error: "validator exploded" });
		await expect(failed).resolves.toEqual({ ok: false, error: "validator exploded" });
		expect(worker.terminated).toBe(false);

		const next = pool.parse("<movie><title>Recovered</title></movie>");
		worker.replyToLastRequest({ values: { movie: { title: "Recovered" } } });
		await expect(next).resolves.toEqual({ ok: true, document: { values: { movie: { title: "Recovered" } } } });
		expect(workers).toHaveLength(1);
	});
});
