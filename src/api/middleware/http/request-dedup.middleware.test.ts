import { afterEach, describe, expect, test } from "bun:test";
import { gunzipSync } from "node:zlib";

import { Elysia } from "elysia";

import { responseCacheMiddleware } from "@/api/middleware/cache/response-cache.middleware";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { systemResourcesService } from "@/config/system-resources.service";
import { invalidateResponseBodies } from "@/utils/cache/response-body.cache";
import { DomainError } from "@/utils/errors/domain.errors";

import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { representationKey, requestDedupMiddleware } from "./request-dedup.middleware";
import { requestLoggerMiddleware } from "./request-logger.middleware";

// Concurrency is driven by gates instead of sleeps: a handler parks on `release`
// until the test has issued the competing request and let pending microtasks run.
function gate() {
	let open!: () => void;
	const promise = new Promise<void>((resolve) => {
		open = resolve;
	});

	return { promise, open };
}

// One macrotask turn: every hook of an already-issued request runs on microtasks, so
// after this a follower has either joined the in-flight leader or it has not.
function settle(): Promise<void> {
	return new Promise((resolve) => {
		setImmediate(resolve);
	});
}

const stubs: MethodStub[] = [];

afterEach(() => {
	for (const stub of stubs.splice(0)) stub.restore();
});

function createApp(handler?: () => string | Promise<string>) {
	return new Elysia().use(requestDedupMiddleware).get("/test", handler ?? (() => "ok"), { deduplicate: {} });
}

// Golden keys: normalized accept-encoding, if-none-match, if-modified-since,
// range, if-range and origin segments, in that order.
const representationCases: ReadonlyArray<{ name: string; headers: Record<string, string>; expected: string }> = [
	{ name: "no representation headers", headers: {}, expected: "\u0000\u0000\u0000\u0000\u0000" },
	{
		name: "a gzip, deflate and br offer",
		headers: { "accept-encoding": "gzip, deflate, br" },
		expected: "gzip,deflate,br\u0000\u0000\u0000\u0000\u0000",
	},
	{
		name: "an upper-case spaced gzip and br offer",
		headers: { "accept-encoding": " GZIP , , BR " },
		expected: "gzip,br\u0000\u0000\u0000\u0000\u0000",
	},
	{ name: "an identity offer", headers: { "accept-encoding": "identity" }, expected: "identity\u0000\u0000\u0000\u0000\u0000" },
	{
		name: "a validator, range and if-range",
		headers: { "accept-encoding": "gzip", "if-none-match": '"abc"', range: "bytes=0-99", "if-range": '"xyz"' },
		expected: 'gzip\u0000"abc"\u0000\u0000bytes=0-99\u0000"xyz"\u0000',
	},
	{ name: "an Accept header only", headers: { accept: "application/json" }, expected: "\u0000\u0000\u0000\u0000\u0000" },
	{ name: "a Vary header only", headers: { vary: "Origin" }, expected: "\u0000\u0000\u0000\u0000\u0000" },
	{ name: "a range only", headers: { range: "bytes=10-" }, expected: "\u0000\u0000\u0000bytes=10-\u0000\u0000" },
	{
		name: "an if-modified-since only",
		headers: { "if-modified-since": "Wed, 21 Oct 2015 07:28:00 GMT" },
		expected: "\u0000\u0000Wed, 21 Oct 2015 07:28:00 GMT\u0000\u0000\u0000",
	},
	{
		name: "an Origin header only",
		headers: { origin: "https://ui.example" },
		expected: "\u0000\u0000\u0000\u0000\u0000https://ui.example",
	},
];

test.each(representationCases)("builds the literal representation key for $name", ({ headers, expected }) => {
	expect(representationKey(new Request("http://localhost/test", { headers }))).toBe(expected);
});

test("concurrent GETs with the same URL and credentials share one execution and one body", async () => {
	const release = gate();
	let calls = 0;
	const app = createApp(async () => {
		calls++;
		await release.promise;

		return `result-${calls}`;
	});

	const req = () => app.handle(new Request("http://localhost/test", { headers: { authorization: "Bearer token-a" } }));
	const leader = req();
	const follower = req();
	await settle();
	release.open();

	const [a, b] = await Promise.all([leader, follower]);
	expect(await a.text()).toBe("result-1");
	expect(await b.text()).toBe("result-1");
	expect(calls).toBe(1);
});

test("does not replay an HTTPS leader's HSTS header to a concurrent plain-HTTP follower", async () => {
	const release = gate();
	let calls = 0;
	const app = new Elysia().use(requestDedupMiddleware).get(
		"/hsts",
		async ({ request, set }) => {
			calls++;
			if (new URL(request.url).protocol === "https:") set.headers["strict-transport-security"] = "max-age=31536000";
			await release.promise;

			return "ok";
		},
		{ deduplicate: {} },
	);

	const secure = app.handle(new Request("https://localhost/hsts"));
	const plain = app.handle(new Request("http://localhost/hsts"));
	await settle();
	release.open();

	const [secureResponse, plainResponse] = await Promise.all([secure, plain]);
	expect(calls).toBe(2);
	expect(secureResponse.headers.get("strict-transport-security")).toBe("max-age=31536000");
	expect(plainResponse.headers.get("strict-transport-security")).toBeNull();
});

test("does not share a response between different URLs", async () => {
	const release = gate();
	let calls = 0;
	const handler = async (body: string) => {
		calls++;
		await release.promise;

		return body;
	};
	const app = new Elysia()
		.use(requestDedupMiddleware)
		.get("/a", () => handler("a"), { deduplicate: {} })
		.get("/b", () => handler("b"), { deduplicate: {} });

	const a = app.handle(new Request("http://localhost/a"));
	const b = app.handle(new Request("http://localhost/b"));
	await settle();
	release.open();

	expect(await (await a).text()).toBe("a");
	expect(await (await b).text()).toBe("b");
	expect(calls).toBe(2);
});

test("does not share a response between different authorization tokens", async () => {
	const release = gate();
	let calls = 0;
	const app = new Elysia().use(requestDedupMiddleware).get(
		"/test",
		async ({ request }) => {
			calls++;
			await release.promise;

			return request.headers.get("authorization");
		},
		{ deduplicate: {} },
	);

	const a = app.handle(new Request("http://localhost/test", { headers: { authorization: "Bearer token-a" } }));
	const b = app.handle(new Request("http://localhost/test", { headers: { authorization: "Bearer token-b" } }));
	await settle();
	release.open();

	expect(await (await a).text()).toBe("Bearer token-a");
	expect(await (await b).text()).toBe("Bearer token-b");
	expect(calls).toBe(2);
});

test("does not share a response between different API keys", async () => {
	const release = gate();
	let calls = 0;
	const app = new Elysia().use(requestDedupMiddleware).get(
		"/test",
		async ({ request }) => {
			calls++;
			await release.promise;

			return request.headers.get("x-api-key");
		},
		{ deduplicate: {} },
	);

	const a = app.handle(new Request("http://localhost/test", { headers: { "x-api-key": "rv_key-a" } }));
	const b = app.handle(new Request("http://localhost/test", { headers: { "x-api-key": "rv_key-b" } }));
	await settle();
	release.open();

	expect(await (await a).text()).toBe("rv_key-a");
	expect(await (await b).text()).toBe("rv_key-b");
	expect(calls).toBe(2);
});

test("does not share a response between different Origins, so each gets its own CORS header", async () => {
	const release = gate();
	let calls = 0;
	const app = new Elysia().use(requestDedupMiddleware).get(
		"/test",
		async ({ request, set }) => {
			calls++;
			const origin = request.headers.get("origin") ?? "";
			set.headers["access-control-allow-origin"] = origin;
			await release.promise;

			return origin;
		},
		{ deduplicate: {} },
	);

	const a = app.handle(new Request("http://localhost/test", { headers: { origin: "https://a.example", cookie: "s=1" } }));
	const b = app.handle(new Request("http://localhost/test", { headers: { origin: "https://b.example", cookie: "s=1" } }));
	await settle();
	release.open();

	const [responseA, responseB] = await Promise.all([a, b]);
	expect(calls).toBe(2);
	expect(responseA.headers.get("access-control-allow-origin")).toBe("https://a.example");
	expect(responseB.headers.get("access-control-allow-origin")).toBe("https://b.example");
});

test("does not share a response between different x-profile-id headers", async () => {
	const release = gate();
	let calls = 0;
	const app = new Elysia().use(requestDedupMiddleware).get(
		"/test",
		async ({ request }) => {
			calls++;
			await release.promise;

			return request.headers.get("x-profile-id");
		},
		{ deduplicate: {} },
	);

	const a = app.handle(new Request("http://localhost/test", { headers: { "x-profile-id": "profile-a" } }));
	const b = app.handle(new Request("http://localhost/test", { headers: { "x-profile-id": "profile-b" } }));
	await settle();
	release.open();

	expect(await (await a).text()).toBe("profile-a");
	expect(await (await b).text()).toBe("profile-b");
	expect(calls).toBe(2);
});

test("POST requests are never shared, even when concurrent with the same URL", async () => {
	const release = gate();
	let calls = 0;
	const app = new Elysia().use(requestDedupMiddleware).post(
		"/test",
		async () => {
			calls++;
			await release.promise;

			return "ok";
		},
		{ deduplicate: {} },
	);

	const first = app.handle(new Request("http://localhost/test", { method: "POST" }));
	const second = app.handle(new Request("http://localhost/test", { method: "POST" }));
	await settle();
	release.open();

	expect((await first).status).toBe(200);
	expect((await second).status).toBe(200);
	expect(calls).toBe(2);
});

test("a request issued after the leader completed runs the handler again", async () => {
	let calls = 0;
	const app = createApp(() => `run-${++calls}`);

	expect(await (await app.handle(new Request("http://localhost/test"))).text()).toBe("run-1");
	expect(await (await app.handle(new Request("http://localhost/test"))).text()).toBe("run-2");
	expect(calls).toBe(2);
});

test("a failing leader hands its error response to concurrent followers without re-running the handler", async () => {
	const release = gate();
	let calls = 0;
	const app = new Elysia()
		.use(domainErrorsMiddleware)
		.use(requestDedupMiddleware)
		.get(
			"/shared-error",
			async () => {
				calls++;
				await release.promise;
				throw new DomainError("internal", "Simulated failure");
			},
			{ deduplicate: {} },
		);

	const leader = app.handle(new Request("http://localhost/shared-error"));
	const follower = app.handle(new Request("http://localhost/shared-error"));
	await settle();
	release.open();

	const [leaderRes, followerRes] = await Promise.all([leader, follower]);
	expect(leaderRes.status).toBe(500);
	expect(followerRes.status).toBe(500);
	expect(await leaderRes.json()).toMatchObject({ statusCode: 500, code: "internal" });
	expect(await followerRes.json()).toMatchObject({ statusCode: 500, code: "internal" });
	expect(calls).toBe(1);
});

test("a follower of a failing leader receives its own request id in the error body", async () => {
	const release = gate();
	const app = new Elysia()
		.use(domainErrorsMiddleware)
		.use(requestLoggerMiddleware)
		.use(requestDedupMiddleware)
		.get(
			"/shared-error-id",
			async () => {
				await release.promise;
				throw new DomainError("internal", "Simulated failure");
			},
			{ deduplicate: {} },
		);

	const leader = app.handle(new Request("http://localhost/shared-error-id", { headers: { "x-request-id": "leader-id" } }));
	const follower = app.handle(new Request("http://localhost/shared-error-id", { headers: { "x-request-id": "follower-id" } }));
	await settle();
	release.open();

	const [leaderRes, followerRes] = await Promise.all([leader, follower]);
	expect(leaderRes.headers.get("x-request-id")).toBe("leader-id");
	expect(followerRes.headers.get("x-request-id")).toBe("follower-id");
	expect(await leaderRes.json()).toMatchObject({ statusCode: 500, code: "internal", requestId: "leader-id" });
	expect(await followerRes.json()).toMatchObject({ statusCode: 500, code: "internal", requestId: "follower-id" });
});

test("a request issued after a failing leader runs the handler again", async () => {
	let calls = 0;
	const app = new Elysia()
		.use(domainErrorsMiddleware)
		.use(requestDedupMiddleware)
		.get(
			"/error-test",
			() => {
				calls++;
				throw new DomainError("internal", "Simulated failure");
			},
			{ deduplicate: {} },
		);

	expect((await app.handle(new Request("http://localhost/error-test"))).status).toBe(500);
	expect((await app.handle(new Request("http://localhost/error-test"))).status).toBe(500);
	expect(calls).toBe(2);
});

test("oversized composed keys are hashed and still deduplicate concurrent requests", async () => {
	const release = gate();
	let calls = 0;
	const app = createApp(async () => {
		calls++;
		await release.promise;

		return "oversized";
	});

	// Composed key (path + auth + cookie) beyond rawKeyMaxLength — must still dedup.
	const giantCookie = `x=${"a".repeat(2200)}`;
	const headers = { authorization: "Bearer token-a", cookie: giantCookie };
	const leader = app.handle(new Request("http://localhost/test", { headers }));
	const follower = app.handle(new Request("http://localhost/test", { headers }));
	await settle();
	release.open();

	expect(await (await leader).text()).toBe("oversized");
	expect(await (await follower).text()).toBe("oversized");
	expect(calls).toBe(1);
});

test("an abandoned leader gives up its slot so later requests lead again", async () => {
	stubs.push(stubMethod(systemResourcesService, "scaledTimeoutMs", () => 30));
	const gates = [gate(), gate(), gate(), gate()];
	const secondEntered = gate();
	const thirdEntered = gate();
	let calls = 0;
	const app = createApp(async () => {
		const index = calls++;
		if (index === 1) secondEntered.open();
		if (index === 2) thirdEntered.open();
		await gates[index]!.promise;

		return `run-${index + 1}`;
	});

	const headers = { authorization: "Bearer abandoned" };
	const request = () => app.handle(new Request("http://localhost/test", { headers }));

	const leader = request();
	await settle();
	const follower = request();
	await secondEntered.promise;
	// The leader is still parked, so its entry is now older than two wait windows.
	await Bun.sleep(70);

	const third = request();
	await thirdEntered.promise;
	await settle();
	const fourth = request();

	for (const opened of gates) opened.open();
	const responses = await Promise.all([leader, follower, third, fourth]);
	expect(calls).toBe(3);
	expect(await responses[2].text()).toBe("run-3");
	expect(await responses[3].text()).toBe("run-3");
});

test("a follower runs the handler itself when the leader does not settle within the wait timeout", async () => {
	stubs.push(stubMethod(systemResourcesService, "scaledTimeoutMs", () => 30));
	const release = gate();
	const bothEntered = gate();
	let calls = 0;
	const app = createApp(async () => {
		const run = ++calls;
		if (run === 2) bothEntered.open();
		await release.promise;

		return `run-${run}`;
	});

	const headers = { authorization: "Bearer slow" };
	const leader = app.handle(new Request("http://localhost/test", { headers }));
	const follower = app.handle(new Request("http://localhost/test", { headers }));
	// The follower only enters the handler after the wait timeout expired on the stuck leader.
	await bothEntered.promise;
	release.open();

	expect(await (await leader).text()).toBe("run-1");
	expect(await (await follower).text()).toBe("run-2");
	expect(calls).toBe(2);
});

test("a follower receives the leader's status(202) code and body, not the status wrapper", async () => {
	const release = gate();
	const app = new Elysia().use(requestDedupMiddleware).get(
		"/queued",
		async ({ status }) => {
			await release.promise;

			return status(202, { queued: true });
		},
		{ deduplicate: {} },
	);

	const leader = app.handle(new Request("http://localhost/queued"));
	const follower = app.handle(new Request("http://localhost/queued"));
	await settle();
	release.open();

	const [leaderRes, followerRes] = await Promise.all([leader, follower]);
	expect(leaderRes.status).toBe(202);
	expect(followerRes.status).toBe(202);
	expect(await followerRes.json()).toEqual({ queued: true });
});

test("a follower receives the leader's cache headers on the shared response", async () => {
	const release = gate();
	let calls = 0;
	const app = new Elysia().use(requestDedupMiddleware).get(
		"/cached-headers",
		async ({ set }) => {
			calls++;
			await release.promise;
			set.headers["Cache-Control"] = "private, no-store";
			set.headers.ETag = '"leader-etag"';
			set.headers.Vary = "Cookie";

			return { queued: true };
		},
		{ deduplicate: {} },
	);

	const leader = app.handle(new Request("http://localhost/cached-headers"));
	const follower = app.handle(new Request("http://localhost/cached-headers"));
	await settle();
	release.open();

	const [leaderRes, followerRes] = await Promise.all([leader, follower]);
	expect(calls).toBe(1);
	expect(await followerRes.json()).toEqual({ queued: true });
	expect(followerRes.headers.get("cache-control")).toBe("private, no-store");
	expect(followerRes.headers.get("etag")).toBe('"leader-etag"');
	expect(followerRes.headers.get("vary")).toBe("Cookie");
	expect(leaderRes.headers.get("cache-control")).toBe("private, no-store");
});

test("a follower of a Response leader does not inherit the leader's per-request headers", async () => {
	const release = gate();
	let calls = 0;
	const app = new Elysia().use(requestDedupMiddleware).get(
		"/binary",
		async ({ set }) => {
			calls++;
			await release.promise;
			set.headers["Cache-Control"] = "private, no-store";
			set.headers["x-request-id"] = "leader-request-id";
			set.headers["set-cookie"] = "session=leader-secret";

			return new Response("binary-result", {
				headers: {
					"content-type": "application/octet-stream",
					"x-request-id": "leader-request-id",
					"set-cookie": "session=leader-secret",
					"x-custom": "leader-value",
				},
			});
		},
		{ deduplicate: {} },
	);

	const leader = app.handle(new Request("http://localhost/binary"));
	const follower = app.handle(new Request("http://localhost/binary"));
	await settle();
	release.open();

	const [leaderRes, followerRes] = await Promise.all([leader, follower]);
	expect(calls).toBe(1);
	expect(await leaderRes.text()).toBe("binary-result");
	expect(await followerRes.text()).toBe("binary-result");
	expect(followerRes.headers.get("content-type")).toBe("application/octet-stream");
	expect(followerRes.headers.get("x-custom")).toBe("leader-value");
	expect(followerRes.headers.get("cache-control")).toBe("private, no-store");
	expect(followerRes.headers.get("x-request-id")).toBeNull();
	expect(followerRes.headers.get("set-cookie")).toBeNull();
	// The leader keeps its own per-request headers: the follower copy must not
	// strip or overwrite the Response Elysia finalizes for the leader.
	expect(leaderRes.headers.get("x-request-id")).toBe("leader-request-id");
});

test("does not hand a compressed leader body to a follower that asked for identity", async () => {
	const release = gate();
	const items = Array.from({ length: 200 }, (_, i) => ({ id: i, payload: `Item ${i} `.repeat(100) }));
	const app = new Elysia()
		.use(requestDedupMiddleware)
		.use(responseCacheMiddleware)
		.get(
			"/encoded",
			async () => {
				await release.promise;

				return { items };
			},
			{ cache: { maxAge: 60 }, deduplicate: {} },
		);

	const leader = app.handle(new Request("http://localhost/encoded", { headers: { "accept-encoding": "gzip" } }));
	const follower = app.handle(new Request("http://localhost/encoded", { headers: { "accept-encoding": "identity" } }));
	await settle();
	release.open();

	const [leaderRes, followerRes] = await Promise.all([leader, follower]);
	expect(leaderRes.headers.get("content-encoding")).toBe("gzip");
	expect(JSON.parse(gunzipSync(Buffer.from(await leaderRes.arrayBuffer())).toString("utf-8"))).toEqual({ items });
	expect(followerRes.headers.get("content-encoding")).toBeNull();
	expect(await followerRes.json()).toEqual({ items });
});

// The factory order (response cache registered before dedup): a primed cache
// serves each concurrent request itself, so no follower ever joins a
// hit-serving leader — the representation is still negotiated per request.
describe("cache hits ahead of dedup", () => {
	test("serves concurrent identical requests from the primed cache without running the handler again", async () => {
		let runs = 0;
		const app = new Elysia()
			.use(responseCacheMiddleware)
			.use(requestDedupMiddleware)
			.get("/hit-identical", () => ({ data: "hit-order", run: ++runs }), { cache: { maxAge: 60 }, deduplicate: {} });

		await app.handle(new Request("http://localhost/hit-identical"));
		const [a, b] = await Promise.all([
			app.handle(new Request("http://localhost/hit-identical")),
			app.handle(new Request("http://localhost/hit-identical")),
		]);

		expect(await a.text()).toBe('{"data":"hit-order","run":1}');
		expect(await b.text()).toBe('{"data":"hit-order","run":1}');
		expect(runs).toBe(1);
	});

	test("negotiates gzip and identity per request for concurrent cache hits", async () => {
		let runs = 0;
		const app = new Elysia()
			.use(responseCacheMiddleware)
			.use(requestDedupMiddleware)
			.get("/hit-encoded", () => ({ data: "x".repeat(2048), run: ++runs }), { cache: { maxAge: 60 }, deduplicate: {} });
		const expectedBody = `{"data":"${"x".repeat(2048)}","run":1}`;
		const expectedEtag = '"5295cb4887b60002"';

		const prime = await app.handle(new Request("http://localhost/hit-encoded"));
		expect(prime.headers.get("ETag")).toBe(expectedEtag);
		expect(await prime.text()).toBe(expectedBody);

		const [gzip, identity] = await Promise.all([
			app.handle(new Request("http://localhost/hit-encoded", { headers: { "accept-encoding": "gzip" } })),
			app.handle(new Request("http://localhost/hit-encoded", { headers: { "accept-encoding": "identity" } })),
		]);

		expect(gzip.headers.get("content-encoding")).toBe("gzip");
		expect(gzip.headers.get("ETag")).toBe(expectedEtag);
		expect(gunzipSync(Buffer.from(await gzip.arrayBuffer())).toString("utf-8")).toBe(expectedBody);
		expect(identity.headers.get("content-encoding")).toBeNull();
		expect(identity.headers.get("ETag")).toBe(expectedEtag);
		expect(await identity.text()).toBe(expectedBody);
		expect(runs).toBe(1);
	});

	test("answers a matching validator with 304 while a concurrent request without one receives the cached body", async () => {
		let runs = 0;
		const app = new Elysia()
			.use(responseCacheMiddleware)
			.use(requestDedupMiddleware)
			.get("/hit-revalidated", () => ({ data: "hit-order", run: ++runs }), { cache: { maxAge: 60 }, deduplicate: {} });

		await app.handle(new Request("http://localhost/hit-revalidated"));
		const [revalidated, plain] = await Promise.all([
			app.handle(new Request("http://localhost/hit-revalidated", { headers: { "if-none-match": '"6e316244a4ec090b"' } })),
			app.handle(new Request("http://localhost/hit-revalidated")),
		]);

		expect(revalidated.status).toBe(304);
		expect(revalidated.headers.get("ETag")).toBe('"6e316244a4ec090b"');
		expect(await revalidated.text()).toBe("");
		expect(plain.status).toBe(200);
		expect(plain.headers.get("ETag")).toBe('"6e316244a4ec090b"');
		expect(await plain.text()).toBe('{"data":"hit-order","run":1}');
		expect(runs).toBe(1);
	});

	test("runs the handler for a revoked-session request instead of serving the primed private cache", async () => {
		let revoked = false;
		let runs = 0;
		const app = new Elysia()
			.derive({ as: "global" }, () => ({ user: revoked ? null : { id: "user-1" } }))
			.use(responseCacheMiddleware)
			.use(requestDedupMiddleware)
			.get("/hit-private", () => ({ run: ++runs }), { cache: { maxAge: 60, private: true }, deduplicate: {} });
		const request = () => new Request("http://localhost/hit-private", { headers: { cookie: "session=abc" } });

		expect(await (await app.handle(request())).text()).toBe('{"run":1}');
		revoked = true;
		expect(await (await app.handle(request())).text()).toBe('{"run":2}');
		revoked = false;
		expect(await (await app.handle(request())).text()).toBe('{"run":2}');
		expect(runs).toBe(2);
	});
});

/** Settles a gated leader and its follower and returns both responses. */
async function settleLeaderAndFollower(
	release: { open(): void },
	leader: Promise<Response>,
	follower: Promise<Response>,
): Promise<[Response, Response]> {
	await settle();
	release.open();

	return await Promise.all([leader, follower]);
}

test("does not hand the leader's 304 to a follower that sent no validator", async () => {
	const release = gate();
	let hold = false;
	const app = new Elysia()
		.use(requestDedupMiddleware)
		.use(responseCacheMiddleware)
		.get(
			"/revalidated",
			async () => {
				if (hold) await release.promise;

				return { data: "revalidated" };
			},
			{ cache: { maxAge: 60 }, deduplicate: {} },
		);
	const first = await app.handle(new Request("http://localhost/revalidated"));
	const etag = first.headers.get("ETag") ?? "";
	invalidateResponseBodies();
	hold = true;

	const leader = app.handle(new Request("http://localhost/revalidated", { headers: { "if-none-match": etag } }));
	const follower = app.handle(new Request("http://localhost/revalidated"));

	const [leaderRes, followerRes] = await settleLeaderAndFollower(release, leader, follower);
	expect(leaderRes.status).toBe(304);
	expect(await leaderRes.text()).toBe("");
	expect(followerRes.status).toBe(200);
	expect(await followerRes.json()).toEqual({ data: "revalidated" });
});

test("does not hand the leader's if-modified-since 304 to a follower that sent no validator", async () => {
	const release = gate();
	const app = new Elysia().use(requestDedupMiddleware).get(
		"/modified",
		async ({ request }) => {
			if (request.headers.get("if-modified-since")) {
				await release.promise;

				return new Response(null, { status: 304 });
			}

			return { data: "fresh" };
		},
		{ deduplicate: {} },
	);

	const leader = app.handle(
		new Request("http://localhost/modified", { headers: { "if-modified-since": "Wed, 21 Oct 2015 07:28:00 GMT" } }),
	);
	const follower = app.handle(new Request("http://localhost/modified"));

	const [leaderRes, followerRes] = await settleLeaderAndFollower(release, leader, follower);
	expect(leaderRes.status).toBe(304);
	expect(await leaderRes.text()).toBe("");
	expect(followerRes.status).toBe(200);
	expect(await followerRes.json()).toEqual({ data: "fresh" });
});
