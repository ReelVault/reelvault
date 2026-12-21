/**
 * Policy: the sole union-branch default divergence pinned below is accepted.
 *
 * The elysia patch changes only the schema-level `hasDefault` gate, so when a
 * schema's only defaults live inside `anyOf` branches the patched build drops
 * them where upstream applies them. No current ReelVault/SDK schema has that
 * shape (plugins are the exposure). If a real schema ever needs it, port
 * upstream's runtime-check shape (PR #2059) instead of widening the gate.
 */
import { describe, expect, it } from "bun:test";
import { join, resolve } from "node:path";

import { Elysia, t } from "elysia";
import { hasProperty } from "elysia/schema";

import { PaginationQuerySchema, PaginationSchema } from "./common.schema";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

const REPO_ROOT = resolve(import.meta.dir, "../../../..");
const LOCKED_ELYSIA_VERSION = "1.4.34";
const PATCH_MARKERS = ['expectedProperty === "default"', 'expectedProperty !== "default"'] as const;
const LOCKED_ELYSIA_PATTERN = /"elysia": \["elysia@([^"]+)"/;

describe("elysia patch hasProperty defaults", () => {
	it("finds no default on an integer whose only default sits on a coercion branch", () => {
		expect(hasProperty("default", t.Integer())).toBe(false);
	});

	it("finds the default on an integer carrying its own default", () => {
		expect(hasProperty("default", t.Integer({ default: 7 }))).toBe(true);
	});

	it("finds no default on a union whose defaults sit only on its branches", () => {
		expect(hasProperty("default", t.Union([t.Integer({ default: 3 }), t.String()]))).toBe(false);
	});

	it("finds the default on a union carrying its own default", () => {
		expect(hasProperty("default", t.Union([t.Integer(), t.String()], { default: 3 }))).toBe(true);
	});

	it("finds no default on an object whose union property carries defaults only on its branches", () => {
		expect(hasProperty("default", t.Object({ x: t.Union([t.Integer({ default: 5 }), t.String()]) }))).toBe(false);
	});

	it("finds the default on an object whose union property carries its own default", () => {
		expect(hasProperty("default", t.Object({ x: t.Union([t.Integer(), t.String()], { default: 5 }) }))).toBe(true);
	});

	it("finds the default on an object with a directly defaulted property", () => {
		expect(hasProperty("default", t.Object({ x: t.Integer({ default: 5 }) }))).toBe(true);
	});

	it("finds the default on an object nested below a property", () => {
		expect(hasProperty("default", t.Object({ x: t.Object({ y: t.Integer({ default: 5 }) }) }))).toBe(true);
	});

	it("finds no default on an object without any default", () => {
		expect(hasProperty("default", t.Object({ x: t.Integer() }))).toBe(false);
	});

	it("still finds a non-default property on a union branch", () => {
		expect(hasProperty("minimum", t.Union([t.Integer({ minimum: 2 }), t.String()]))).toBe(true);
	});

	it("still finds a non-default property on an object union branch", () => {
		expect(hasProperty("minimum", t.Object({ x: t.Union([t.Integer({ minimum: 2 }), t.String()]) }))).toBe(true);
	});
});

describe("union-branch defaults in query and body under the elysia patch", () => {
	it("drops a query default that lives only in a union branch - known deviation from upstream", async () => {
		const app = new Elysia().get("/", ({ query }) => query, {
			query: t.Object({ x: t.Optional(t.Union([t.String({ default: "hi" }), t.Number()])) }),
		});

		const response = await app.handle(new Request("http://localhost/"));

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({});
	});

	it("drops a body default that lives only in a union branch - known deviation from upstream", async () => {
		const app = new Elysia().post("/", ({ body }) => body, {
			body: t.Object({ x: t.Optional(t.Union([t.String({ default: "hi" }), t.Number()])) }),
		});

		const response = await app.handle(
			new Request("http://localhost/", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }),
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({});
	});

	it("applies a union-branch query default beside a direct default elsewhere", async () => {
		const app = new Elysia().get("/", ({ query }) => query, {
			query: t.Object({
				x: t.Optional(t.Union([t.String({ default: "hi" }), t.Number()])),
				y: t.Optional(t.String({ default: "there" })),
			}),
		});

		const response = await app.handle(new Request("http://localhost/"));

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ x: "hi", y: "there" });
	});

	it("applies a union-branch body default beside a direct default elsewhere", async () => {
		const app = new Elysia().post("/", ({ body }) => body, {
			body: t.Object({
				x: t.Optional(t.Union([t.String({ default: "hi" }), t.Number()])),
				y: t.Optional(t.String({ default: "there" })),
			}),
		});

		const response = await app.handle(
			new Request("http://localhost/", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }),
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ x: "hi", y: "there" });
	});

	it("applies a required direct query default", async () => {
		const app = new Elysia().get("/", ({ query }) => query, {
			query: t.Object({ x: t.String({ default: "hi" }) }),
		});

		const response = await app.handle(new Request("http://localhost/"));

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ x: "hi" });
	});

	it("applies a required direct body default", async () => {
		const app = new Elysia().post("/", ({ body }) => body, {
			body: t.Object({ x: t.String({ default: "hi" }) }),
		});

		const response = await app.handle(
			new Request("http://localhost/", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }),
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ x: "hi" });
	});

	it("applies an optional direct query default", async () => {
		const app = new Elysia().get("/", ({ query }) => query, {
			query: t.Object({ x: t.Optional(t.String({ default: "hi" })) }),
		});

		const response = await app.handle(new Request("http://localhost/"));

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ x: "hi" });
	});

	it("applies an optional direct body default", async () => {
		const app = new Elysia().post("/", ({ body }) => body, {
			body: t.Object({ x: t.Optional(t.String({ default: "hi" })) }),
		});

		const response = await app.handle(
			new Request("http://localhost/", { method: "POST", headers: { "content-type": "application/json" }, body: "{}" }),
		);

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ x: "hi" });
	});
});

describe("pagination defaults under the elysia patch", () => {
	it("applies the declared pagination defaults to a request without page or limit", async () => {
		const app = new Elysia().get("/", ({ query }) => query, {
			query: PaginationQuerySchema({ defaultPage: 1, defaultLimit: 25 }),
		});

		const response = await app.handle(new Request("http://localhost/"));

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({ page: 1, limit: 25 });
	});

	it("leaves page and limit unset when no pagination defaults are declared", async () => {
		const app = new Elysia().get("/", ({ query }) => query, { query: PaginationSchema });

		const response = await app.handle(new Request("http://localhost/"));

		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({});
	});
});

describe("installed elysia patch pin", () => {
	it("carries the patch markers in the installed ESM schema", async () => {
		const installed = await Bun.file(join(REPO_ROOT, "node_modules/elysia/dist/schema.mjs")).text();

		for (const marker of PATCH_MARKERS) expect(installed).toContain(marker);
	});

	it("pins the patch file to the locked elysia version", async () => {
		const [manifestText, lockText, patchText] = await Promise.all([
			Bun.file(join(REPO_ROOT, "package.json")).text(),
			Bun.file(join(REPO_ROOT, "bun.lock")).text(),
			Bun.file(join(REPO_ROOT, "patches/elysia@1.4.34.patch")).text(),
		]);
		const manifest: unknown = JSON.parse(manifestText);
		const patchedDependencies = isRecord(manifest) && isRecord(manifest.patchedDependencies) ? manifest.patchedDependencies : undefined;
		const patchPath = patchedDependencies?.[`elysia@${LOCKED_ELYSIA_VERSION}`];
		const locked = LOCKED_ELYSIA_PATTERN.exec(lockText)?.[1];

		expect(locked).toBe(LOCKED_ELYSIA_VERSION);
		expect(patchPath).toBe("patches/elysia@1.4.34.patch");
		for (const marker of PATCH_MARKERS) expect(patchText).toContain(marker);
	});
});
