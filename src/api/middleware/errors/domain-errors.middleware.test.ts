import { expect, test } from "bun:test";

import { Elysia, t } from "elysia";

import { requestLoggerMiddleware } from "@/api/middleware/http/request-logger.middleware";
import { DomainError } from "@/utils/errors/domain.errors";

import { foreignDecodeCheckError, foreignDecodeWrapper, foreignEncodeCheckError } from "./domain-errors-transform.fixture";
import { domainErrorsMiddleware } from "./domain-errors.middleware";

test("domain error middleware maps categories to HTTP responses without user-facing text", async () => {
	const app = new Elysia()
		.use(domainErrorsMiddleware)
		.get("/validation", () => {
			throw new DomainError("validation", "Invalid input");
		})
		.get("/conflict", () => {
			throw new DomainError("conflict", "Already exists");
		});

	const [validation, conflict] = await Promise.all([
		app.handle(new Request("http://localhost/validation")),
		app.handle(new Request("http://localhost/conflict")),
	]);

	expect(validation.status).toBe(400);
	expect(await validation.json()).toMatchObject({ statusCode: 400, code: "validation" });
	expect(conflict.status).toBe(409);
	expect(await conflict.json()).toMatchObject({ statusCode: 409, code: "conflict" });
});

test("domain error middleware carries a granular code and params", async () => {
	const app = new Elysia().use(domainErrorsMiddleware).get("/missing", () => {
		throw new DomainError("not_found", "Profile missing", { code: "profile.not_found", params: { profileId: "p1", retryable: false } });
	});

	const res = await app.handle(new Request("http://localhost/missing"));
	expect(res.status).toBe(404);
	expect(await res.json()).toMatchObject({
		statusCode: 404,
		code: "profile.not_found",
		params: { profileId: "p1", retryable: false },
	});
});

test("domain error middleware includes details when provided", async () => {
	const app = new Elysia().use(domainErrorsMiddleware).get("/with-details", () => {
		throw new DomainError("validation", "Invalid input", { details: { field: "email" } });
	});

	const res = await app.handle(new Request("http://localhost/with-details"));
	expect(res.status).toBe(400);
	expect(await res.json()).toMatchObject({
		statusCode: 400,
		code: "validation",
		details: { field: "email" },
	});
});

test("domain error details are projected to JSON-safe primitives, records and arrays", async () => {
	const details: Record<string, unknown> = {
		field: "email",
		badNumber: Number.NaN,
		big: 1n,
		fn: () => "nope",
		when: new Date("2026-01-01T00:00:00.000Z"),
		nested: { keep: true, drop: undefined, list: [1, "two", undefined, () => 0] },
	};
	details.self = details;
	const app = new Elysia().use(domainErrorsMiddleware).get("/projected", () => {
		throw new DomainError("validation", "Invalid input", { details });
	});

	const res = await app.handle(new Request("http://localhost/projected"));

	expect(res.status).toBe(400);
	expect(await res.json()).toMatchObject({
		details: {
			field: "email",
			nested: { keep: true, list: [1, "two", null, null] },
		},
	});
});

test("elysia request validation is mapped to the same envelope", async () => {
	const app = new Elysia().use(domainErrorsMiddleware).post("/echo", ({ body }) => body, {
		body: t.Object({ name: t.String() }),
	});

	const res = await app.handle(
		new Request("http://localhost/echo", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ name: 123 }),
		}),
	);

	expect(res.status).toBe(400);
	const payload = (await res.json()) as { statusCode: number; code: string; details?: unknown };
	expect(payload.statusCode).toBe(400);
	expect(payload.code).toBe("validation.invalid_request");
});

test("a response that violates its own schema is a server error, not a client validation error", async () => {
	const app = new Elysia().use(domainErrorsMiddleware).get("/broken", () => ({ count: 1 }), {
		response: t.Object({ count: t.Number({ minimum: 10 }) }),
	});

	const res = await app.handle(new Request("http://localhost/broken"));

	expect(res.status).toBe(500);
	expect(await res.json()).toMatchObject({ statusCode: 500, code: "internal" });
});

test("invalid query input stays a 400 even when the route also declares a response schema", async () => {
	const app = new Elysia().use(domainErrorsMiddleware).get("/typed", ({ query }) => ({ page: query.page }), {
		query: t.Object({ page: t.Numeric() }),
		response: t.Object({ page: t.Number() }),
	});

	const res = await app.handle(new Request("http://localhost/typed?page=abc"));

	expect(res.status).toBe(400);
	expect(((await res.json()) as { code: string }).code).toBe("validation.invalid_request");
});

test("a 429 with retryAfterSeconds also sends the Retry-After header", async () => {
	const app = new Elysia().use(domainErrorsMiddleware).get("/slow-down", () => {
		throw new DomainError("too_many_requests", "Too many", { code: "rate_limit.exceeded", params: { retryAfterSeconds: 12.2 } });
	});

	const res = await app.handle(new Request("http://localhost/slow-down"));

	expect(res.status).toBe(429);
	expect(res.headers.get("retry-after")).toBe("13");
	expect(((await res.json()) as { params: { retryAfterSeconds: number } }).params.retryAfterSeconds).toBe(12.2);
});

test("a 429 without a retry hint sends no Retry-After header", async () => {
	const app = new Elysia().use(domainErrorsMiddleware).get("/busy", () => {
		throw new DomainError("too_many_requests", "Too many");
	});

	const res = await app.handle(new Request("http://localhost/busy"));

	expect(res.status).toBe(429);
	expect(res.headers.get("retry-after")).toBeNull();
});

test("an uploaded file of the wrong type is a client validation error, not a server error", async () => {
	const app = new Elysia().use(domainErrorsMiddleware).post("/avatar", ({ body }) => body, {
		body: t.Object({ file: t.File({ type: "image/*" }) }),
	});
	const form = new FormData();
	form.set("file", new File(['<svg xmlns="http://www.w3.org/2000/svg"/>'], "avatar.svg", { type: "image/svg+xml" }));

	const res = await app.handle(new Request("http://localhost/avatar", { method: "POST", body: form }));

	expect(res.status).toBe(400);
	expect(await res.json()).toMatchObject({ statusCode: 400, code: "validation.invalid_request" });
});

test("a decode check error from another TypeBox copy is a client validation error, not a server error", async () => {
	const app = new Elysia().use(domainErrorsMiddleware).get("/foreign", () => {
		throw foreignDecodeCheckError();
	});

	const res = await app.handle(new Request("http://localhost/foreign"));

	expect(res.status).toBe(400);
	expect(await res.json()).toMatchObject({ statusCode: 400, code: "validation.invalid_request" });
});

test("a decode wrapper carrying a foreign decode check error is a client validation error, not a server error", async () => {
	const app = new Elysia().use(domainErrorsMiddleware).get("/wrapped", () => {
		throw foreignDecodeWrapper(foreignDecodeCheckError());
	});

	const res = await app.handle(new Request("http://localhost/wrapped"));

	expect(res.status).toBe(400);
	expect(await res.json()).toMatchObject({ statusCode: 400, code: "validation.invalid_request" });
});

test("an encode check error from another TypeBox copy stays a server error", async () => {
	const app = new Elysia().use(domainErrorsMiddleware).get("/foreign-encode", () => {
		throw foreignEncodeCheckError();
	});

	const res = await app.handle(new Request("http://localhost/foreign-encode"));

	expect(res.status).toBe(500);
	expect(await res.json()).toMatchObject({ statusCode: 500, code: "internal" });
});

test("a plain error carrying only the decode message stays a server error", async () => {
	const app = new Elysia().use(domainErrorsMiddleware).get("/plain", () => {
		throw new Error("Unable to decode value as it does not match the expected schema");
	});

	const res = await app.handle(new Request("http://localhost/plain"));

	expect(res.status).toBe(500);
	expect(await res.json()).toMatchObject({ statusCode: 500, code: "internal" });
});

test("a query value matching no union member is a client validation error, not a server error", async () => {
	const app = new Elysia().use(domainErrorsMiddleware).get("/echo", ({ query }) => query, {
		query: t.Object({
			include: t.Optional(t.Union([t.String({ maxLength: 3 }), t.Array(t.String({ maxLength: 3 }), { maxItems: 1 })])),
		}),
	});

	const res = await app.handle(new Request("http://localhost/echo?include=toolongname"));

	expect(res.status).toBe(400);
	expect(await res.json()).toMatchObject({ statusCode: 400, code: "validation.invalid_request" });
});

test("an invalid body returns a problem document with a pointer to the failing field", async () => {
	const app = new Elysia().use(domainErrorsMiddleware).post("/echo", ({ body }) => body, {
		body: t.Object({ name: t.String() }),
	});

	const res = await app.handle(
		new Request("http://localhost/echo", {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ name: 123 }),
		}),
	);

	expect(res.status).toBe(400);
	expect(res.headers.get("content-type")).toBe("application/problem+json");
	expect(await res.json()).toEqual({
		type: "https://reelvault.org/problems/validation.invalid_request",
		title: "Bad Request",
		status: 400,
		detail: "The request could not be validated.",
		instance: "/echo",
		errors: [{ pointer: "/name" }],
		statusCode: 400,
		code: "validation.invalid_request",
		details: [{ path: "/name", message: "Expected string" }],
	});
});

test("an invalid query parameter is reported as a problem parameter", async () => {
	const app = new Elysia().use(domainErrorsMiddleware).get("/search", ({ query }) => query, {
		query: t.Object({ page: t.Numeric() }),
	});

	const res = await app.handle(new Request("http://localhost/search?page=abc"));

	expect(res.status).toBe(400);
	expect(await res.json()).toMatchObject({
		type: "https://reelvault.org/problems/validation.invalid_request",
		title: "Bad Request",
		status: 400,
		instance: "/search",
		errors: [{ parameter: "page" }],
		code: "validation.invalid_request",
	});
});

test("error categories map to stable problem titles and types", async () => {
	const app = new Elysia()
		.use(domainErrorsMiddleware)
		.get("/unauthorized", () => {
			throw new DomainError("unauthorized", "No session");
		})
		.get("/forbidden", () => {
			throw new DomainError("forbidden", "No access");
		})
		.get("/not-found", () => {
			throw new DomainError("not_found", "Gone");
		})
		.get("/conflict", () => {
			throw new DomainError("conflict", "Duplicate");
		})
		.get("/limited", () => {
			throw new DomainError("too_many_requests", "Slow down");
		})
		.get("/broken", () => {
			throw new DomainError("internal", "Bug");
		});

	const responses = await Promise.all(
		["unauthorized", "forbidden", "not-found", "conflict", "limited", "broken"].map((path) =>
			app.handle(new Request(`http://localhost/${path}`)),
		),
	);
	const bodies = await Promise.all(responses.map(async (response) => await response.json()));

	expect(responses.map((response) => response.status)).toEqual([401, 403, 404, 409, 429, 500]);
	expect(bodies).toEqual([
		{
			type: "https://reelvault.org/problems/unauthorized",
			title: "Unauthorized",
			status: 401,
			detail: "Authentication is required.",
			instance: "/unauthorized",
			statusCode: 401,
			code: "unauthorized",
		},
		{
			type: "https://reelvault.org/problems/forbidden",
			title: "Forbidden",
			status: 403,
			detail: "You do not have permission to perform this request.",
			instance: "/forbidden",
			statusCode: 403,
			code: "forbidden",
		},
		{
			type: "https://reelvault.org/problems/not_found",
			title: "Not Found",
			status: 404,
			detail: "The requested resource was not found.",
			instance: "/not-found",
			statusCode: 404,
			code: "not_found",
		},
		{
			type: "https://reelvault.org/problems/conflict",
			title: "Conflict",
			status: 409,
			detail: "The request conflicts with the current state of the resource.",
			instance: "/conflict",
			statusCode: 409,
			code: "conflict",
		},
		{
			type: "https://reelvault.org/problems/too_many_requests",
			title: "Too Many Requests",
			status: 429,
			detail: "Too many requests were sent. Try again later.",
			instance: "/limited",
			statusCode: 429,
			code: "too_many_requests",
		},
		{
			type: "https://reelvault.org/problems/internal",
			title: "Internal Server Error",
			status: 500,
			detail: "An unexpected error occurred.",
			instance: "/broken",
			statusCode: 500,
			code: "internal",
		},
	]);
});

test("a domain error answers with its own code, never a category-derived rewrite", async () => {
	const app = new Elysia().use(domainErrorsMiddleware).get("/odd", () => {
		// A catalogued code from a different vocabulary than the category: the
		// middleware keeps the code and takes only the status from the category.
		throw new DomainError("validation", "Invalid input", { code: "profile.not_found" });
	});

	const res = await app.handle(new Request("http://localhost/odd"));

	expect(res.status).toBe(400);
	expect(await res.json()).toMatchObject({
		type: "https://reelvault.org/problems/profile.not_found",
		title: "Bad Request",
		status: 400,
		instance: "/odd",
		code: "profile.not_found",
	});
});

test("a problem document never carries the diagnostic message, a path or a query secret", async () => {
	const app = new Elysia().use(domainErrorsMiddleware).get("/leak", () => {
		throw new DomainError("internal", "SELECT password FROM /home/gam24/.env at /src/secret.ts:12 hunter2");
	});

	const res = await app.handle(new Request("http://localhost/leak?token=hunter2"));
	const body = await res.text();

	expect(res.status).toBe(500);
	expect(body).not.toContain("hunter2");
	expect(body).not.toContain("/home/gam24/.env");
	expect(body).not.toContain("SELECT password");
	expect(body).not.toContain("/src/secret.ts");
	expect(body).toContain('"instance":"/leak"');
});

test("an error while handling an error still answers the problem envelope", async () => {
	const hostile = new Error("hostile error");
	Object.defineProperty(hostile, "code", { value: "UNKNOWN", enumerable: true });
	Object.defineProperty(hostile, "cause", {
		enumerable: true,
		get(): never {
			throw new Error("getter exploded");
		},
	});
	const app = new Elysia().use(domainErrorsMiddleware).get("/hostile", () => {
		throw hostile;
	});

	const res = await app.handle(new Request("http://localhost/hostile"));

	expect(res.status).toBe(500);
	expect(res.headers.get("content-type")).toBe("application/problem+json");
	expect(await res.json()).toMatchObject({ statusCode: 500, code: "internal" });
});

test("the problem document carries the propagated request id", async () => {
	const app = new Elysia()
		.use(requestLoggerMiddleware)
		.use(domainErrorsMiddleware)
		.get("/identified", () => {
			throw new DomainError("not_found", "Gone");
		});

	const res = await app.handle(new Request("http://localhost/identified", { headers: { "x-request-id": "req-123" } }));

	expect(res.headers.get("x-request-id")).toBe("req-123");
	expect(await res.json()).toMatchObject({ instance: "/identified", requestId: "req-123", code: "not_found" });
});
