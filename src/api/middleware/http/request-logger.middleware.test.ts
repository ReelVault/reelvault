import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";

import type { LogMeta } from "@reelvault/sdk/common";
import { Elysia, status } from "elysia";

import { getStampedClientIp } from "@/utils/http/client-ip.utils";
import { currentLogContext, runWithLogContext } from "@/utils/logging/log-context.utils";
import { currentLogLevel, setLogLevel } from "@/utils/logging/logger.utils";

import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../tests/helpers/module-mock.helper";
import { logRequestFailure, requestLoggerMiddleware, responseStatus } from "./request-logger.middleware";

describe("responseStatus", () => {
	test("a status(code, body) result is logged with the code it is sent with", () => {
		expect(responseStatus(status(202, { enqueued: 0 }), {})).toBe(202);
	});

	test("a Response is logged with its own status", () => {
		expect(responseStatus(new Response("created", { status: 201 }), {})).toBe(201);
	});

	test("a plain value is logged with the status set on the context, or 200 when none is set", () => {
		expect(responseStatus({ ok: true }, { status: 204 })).toBe(204);
		expect(responseStatus({ ok: true }, {})).toBe(200);
	});
});

const GENERATED_UUID_PATTERN = /^[0-9a-f-]{36}$/;

describe("request id correlation", () => {
	const app = new Elysia().use(requestLoggerMiddleware).get("/id", ({ requestId }) => ({ requestId }));

	test("echoes an accepted client request id and replaces an invalid one", async () => {
		const accepted = await app.handle(new Request("http://localhost/id", { headers: { "x-request-id": "client-id_1" } }));
		const rejected = await app.handle(new Request("http://localhost/id", { headers: { "x-request-id": "bad id!" } }));

		expect(accepted.headers.get("x-request-id")).toBe("client-id_1");
		expect(await accepted.json()).toEqual({ requestId: "client-id_1" });
		expect(rejected.headers.get("x-request-id")).toMatch(GENERATED_UUID_PATTERN);
		expect(await rejected.json()).toEqual({ requestId: rejected.headers.get("x-request-id") });
	});

	test("carries the request id in the async context visible to the route", async () => {
		const route = new Elysia().use(requestLoggerMiddleware).get("/context", () => ({ context: currentLogContext() }));

		const response = await runWithLogContext({ requestId: "ctx-request-id" }, () =>
			route.handle(new Request("http://localhost/context", { headers: { "x-request-id": "ignored-header" } })),
		);

		expect(await response.json()).toEqual({ context: { requestId: "ctx-request-id" } });
	});
});

describe("failure log fallback", () => {
	const initialLevel = currentLogLevel();
	afterAll(() => {
		setLogLevel(initialLevel);
	});

	test("logs a client failure through the pino logger when the access fast path is unavailable", () => {
		setLogLevel("info");
		const chunks: string[] = [];
		const stdout = spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
			chunks.push(chunk.toString());

			return true;
		});
		try {
			logRequestFailure(
				{ request: new Request("http://localhost/v1/missing"), set: {}, requestId: "req-failure-1", requestPath: "/v1/missing" },
				{ status: 404, code: "not_found" },
			);
		} finally {
			stdout.mockRestore();
		}

		const record = JSON.parse(chunks.join("").trim());
		expect(record).toMatchObject({
			level: 30,
			requestId: "req-failure-1",
			path: "/v1/missing",
			method: "GET",
			status: 404,
			code: "not_found",
		});
	});
});

describe("access log record", () => {
	const accessRecords: Array<{ message: string; meta: LogMeta }> = [];
	const initialLevel = currentLogLevel();
	beforeAll(() => {
		mockModuleWithRealExports("@/utils/logging/logger.utils", {
			logAccessRecord: (message: string, meta: LogMeta) => {
				accessRecords.push({ message, meta });

				return true;
			},
		});
	});
	afterAll(() => {
		setLogLevel(initialLevel);
		restoreModuleMocks();
	});

	test("carries only server-side fields, never request headers", async () => {
		setLogLevel("info");
		const app = new Elysia().use(requestLoggerMiddleware).get("/safe", () => "ok");

		const response = await app.handle(
			new Request("http://localhost/safe", { headers: { authorization: "Bearer top-secret", cookie: "session=top-secret" } }),
		);

		expect(response.status).toBe(200);
		expect(accessRecords).toHaveLength(1);
		const record = accessRecords[0]?.meta ?? {};
		// The fast path skips the sanitizer, so its record is pinned to the fields that are safe by construction.
		const allowedKeys = new Set(["requestId", "path", "method", "durationMs", "status", "code", "clientIp", "userId", "profileId"]);
		expect(Object.keys(record).filter((key) => !allowedKeys.has(key))).toEqual([]);
		expect(JSON.stringify(record)).not.toContain("top-secret");
	});

	test("redacts a cast link from the logged path", async () => {
		setLogLevel("info");
		const app = new Elysia().use(requestLoggerMiddleware).get("/playback-sessions/:sessionId/cast/:link", () => "ok");

		const response = await app.handle(new Request("http://localhost/playback-sessions/session-1/cast/secret-link-value"));

		expect(response.status).toBe(200);
		const record = accessRecords.at(-1)?.meta ?? {};
		expect(record.path).toBe("/playback-sessions/session-1/cast/:link");
		expect(JSON.stringify(accessRecords)).not.toContain("secret-link-value");
	});

	test("skips successful health checks and metric scrapes but not lookalike paths", async () => {
		setLogLevel("info");
		const app = new Elysia()
			.use(requestLoggerMiddleware)
			.get("/v1/health", () => "ok")
			.get("/v1/health/live", () => "ok")
			.get("/metrics", () => "ok")
			.get("/v1/healthz", () => "ok")
			.get("/metricsfoo", () => "ok");
		const before = accessRecords.length;

		for (const path of ["/v1/health", "/v1/health/live", "/metrics", "/v1/healthz", "/metricsfoo"]) {
			await app.handle(new Request(`http://localhost${path}`));
		}

		expect(accessRecords.slice(before).map((entry) => entry.meta.path)).toEqual(["/v1/healthz", "/metricsfoo"]);
	});

	test("a thrown 4xx keeps its code suffix on the access fast path", () => {
		setLogLevel("info");
		const context = { request: new Request("http://localhost/v1/missing"), set: {}, requestId: "req-fast-1", requestPath: "/v1/missing" };
		const before = accessRecords.length;
		const written: string[] = [];
		const stdout = spyOn(process.stdout, "write").mockImplementation((chunk: string | Uint8Array) => {
			written.push(chunk.toString());

			return true;
		});
		try {
			logRequestFailure(context, { status: 404, code: "not_found" });
			logRequestFailure(context, { status: 400 });
		} finally {
			stdout.mockRestore();
		}

		const logged = accessRecords.slice(before);
		expect(logged.map((entry) => entry.message)).toEqual(["GET /v1/missing → 404 (not_found)", "GET /v1/missing → 400"]);
		expect(logged[0]?.meta).toMatchObject({ requestId: "req-fast-1", path: "/v1/missing", method: "GET", status: 404, code: "not_found" });
		// The fast path replaced the pino record, it did not add to it.
		expect(written).toEqual([]);
	});
});

describe("quiet access paths", () => {
	// Snapshotted before the module is replaced: a mock that calls back into itself would recurse forever.
	const realGetStampedClientIp = getStampedClientIp;
	const initialLevel = currentLogLevel();
	let clientIpReads = 0;

	beforeAll(() => {
		mockModuleWithRealExports("@/utils/http/client-ip.utils", {
			getStampedClientIp: (...args: Parameters<typeof realGetStampedClientIp>) => {
				clientIpReads += 1;

				return realGetStampedClientIp(...args);
			},
		});
	});
	afterAll(() => {
		setLogLevel(initialLevel);
		restoreModuleMocks();
	});

	test("checks a successful health path before building its access record", async () => {
		setLogLevel("info");
		clientIpReads = 0;
		const app = new Elysia().use(requestLoggerMiddleware).get("/v1/health", () => "ok");

		await app.handle(new Request("http://localhost/v1/health"));

		// The client IP is one field of the record: reading it means the record was built for a path that would discard it.
		expect(clientIpReads).toBe(0);
	});

	test("builds the access record of a logged request", async () => {
		setLogLevel("info");
		clientIpReads = 0;
		const app = new Elysia().use(requestLoggerMiddleware).get("/v1/items", () => "ok");

		await app.handle(new Request("http://localhost/v1/items"));

		expect(clientIpReads).toBe(1);
	});
});
