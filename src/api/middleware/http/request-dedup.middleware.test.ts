import { afterEach, expect, test } from "bun:test";
import { gunzipSync } from "node:zlib";
import Elysia from "elysia";
import { responseCacheMiddleware } from "@/api/middleware/cache/response-cache.middleware";
import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";
import { systemResourcesService } from "@/config/system-resources.service";
import { invalidateResponseBodies } from "@/utils/cache/response-body.cache";
import { DomainError } from "@/utils/errors/domain.errors";
import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { representationKey, requestDedupMiddleware } from "./request-dedup.middleware";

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

// Golden keys captured from the array-join implementation before the
// template-literal change: normalized accept-encoding, if-none-match, range
// and if-range segments, in that order.
const representationCases: ReadonlyArray<{ name: string; headers: Record<string, string>; expected: string }> = [
	{ name: "no representation headers", headers: {}, expected: "\u0000\u0000\u0000" },
	{
		name: "a gzip, deflate and br offer",
		headers: { "accept-encoding": "gzip, deflate, br" },
		expected: "gzip,deflate,br\u0000\u0000\u0000",
	},
	{
		name: "an upper-case spaced gzip and br offer",
		headers: { "accept-encoding": " GZIP , , BR " },
		expected: "gzip,br\u0000\u0000\u0000",
	},
	{ name: "an identity offer", headers: { "accept-encoding": "identity" }, expected: "identity\u0000\u0000\u0000" },
	{
		name: "a validator, range and if-range",
		headers: { "accept-encoding": "gzip", "if-none-match": '"abc"', range: "bytes=0-99", "if-range": '"xyz"' },
		expected: 'gzip\u0000"abc"\u0000bytes=0-99\u0000"xyz"',
	},
	{ name: "an Accept header only", headers: { accept: "application/json" }, expected: "\u0000\u0000\u0000" },
	{ name: "a Vary header only", headers: { vary: "Origin" }, expected: "\u0000\u0000\u0000" },
	{ name: "a range only", headers: { range: "bytes=10-" }, expected: "\u0000\u0000bytes=10-\u0000" },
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
	await settle();
	release.open();

	const [leaderRes, followerRes] = await Promise.all([leader, follower]);
	expect(leaderRes.status).toBe(304);
	expect(await leaderRes.text()).toBe("");
	expect(followerRes.status).toBe(200);
	expect(await followerRes.json()).toEqual({ data: "revalidated" });
});
