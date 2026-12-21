import { describe, expect, it } from "bun:test";

import { Elysia, t } from "elysia";

import { domainErrorsMiddleware } from "@/api/middleware/errors/domain-errors.middleware";

import { BoundedNumeric, ClampedNumeric, PaginationSchema } from "./common.schema";

describe("ClampedNumeric", () => {
	it("clamps query values above and below the configured bounds", async () => {
		const app = new Elysia().get("/", ({ query }) => query, {
			query: t.Object({ limit: t.Optional(ClampedNumeric(1, 100)) }),
		});

		const upperResponse = await app.handle(new Request("http://localhost/?limit=200"));
		const lowerResponse = await app.handle(new Request("http://localhost/?limit=0"));

		expect(upperResponse.status).toBe(200);
		expect(await upperResponse.json()).toEqual({ limit: 100 });
		expect(lowerResponse.status).toBe(200);
		expect(await lowerResponse.json()).toEqual({ limit: 1 });
	});

	it("refuses a fractional query value as a validation error", async () => {
		const app = new Elysia().use(domainErrorsMiddleware).get("/", ({ query }) => query, {
			query: t.Object({ limit: t.Optional(ClampedNumeric(1, 100)) }),
		});

		const response = await app.handle(new Request("http://localhost/?limit=1.5"));

		expect(response.status).toBe(400);
		expect(await response.json()).toMatchObject({ statusCode: 400, code: "validation.invalid_request" });
	});
});

describe("BoundedNumeric", () => {
	it("accepts the bounds and values inside them and refuses values outside them", async () => {
		const app = new Elysia().use(domainErrorsMiddleware).get("/", ({ query }) => query, {
			query: t.Object({ limit: t.Optional(BoundedNumeric(3, 5, 5)) }),
		});

		for (const query of ["limit=3", "limit=4", "limit=5"]) {
			const response = await app.handle(new Request(`http://localhost/?${query}`));

			expect(response.status).toBe(200);
			expect(await response.json()).toEqual({ limit: Number(query.slice("limit=".length)) });
		}
		for (const query of ["limit=2", "limit=6", "limit=0", "limit=99"]) {
			const response = await app.handle(new Request(`http://localhost/?${query}`));

			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({ statusCode: 400, code: "validation.invalid_request" });
		}
	});

	it("applies the default when the value is omitted and stays absent without one", async () => {
		const withDefault = new Elysia().get("/", ({ query }) => query, {
			query: t.Object({ limit: t.Optional(BoundedNumeric(1, 50, 10)) }),
		});
		const withoutDefault = new Elysia().get("/", ({ query }) => query, {
			query: t.Object({ limit: t.Optional(BoundedNumeric(1, 50)) }),
		});

		const defaulted = await withDefault.handle(new Request("http://localhost/"));
		const absent = await withoutDefault.handle(new Request("http://localhost/"));

		expect(await defaulted.json()).toEqual({ limit: 10 });
		expect(await absent.json()).toEqual({});
	});

	it("refuses a fractional or non-numeric value as a validation error", async () => {
		const app = new Elysia().use(domainErrorsMiddleware).get("/", ({ query }) => query, {
			query: t.Object({ limit: t.Optional(BoundedNumeric(1, 100)) }),
		});

		for (const query of ["limit=1.5", "limit=abc"]) {
			const response = await app.handle(new Request(`http://localhost/?${query}`));

			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({ statusCode: 400, code: "validation.invalid_request" });
		}
	});
});

describe("PaginationSchema", () => {
	it("clamps an oversized page and limit to the server bounds", async () => {
		const app = new Elysia().get("/", ({ query }) => query, { query: PaginationSchema });

		const response = await app.handle(new Request("http://localhost/?page=200000&limit=9999"));

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ page: 100_000, limit: 500 });
	});

	it("refuses a fractional page or limit as a validation error", async () => {
		const app = new Elysia().use(domainErrorsMiddleware).get("/", ({ query }) => query, { query: PaginationSchema });

		for (const query of ["page=1.5", "limit=1.5"]) {
			const response = await app.handle(new Request(`http://localhost/?${query}`));

			expect(response.status).toBe(400);
			expect(await response.json()).toMatchObject({ statusCode: 400, code: "validation.invalid_request" });
		}
	});
});
