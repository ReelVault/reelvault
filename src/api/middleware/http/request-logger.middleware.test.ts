import { describe, expect, test } from "bun:test";
import { Elysia, status } from "elysia";
import { currentLogContext, runWithLogContext } from "@/utils/logging/log-context.utils";
import { requestLoggerMiddleware, responseStatus } from "./request-logger.middleware";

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
