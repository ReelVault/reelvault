import { expect, test } from "bun:test";

import { openapi } from "@elysiajs/openapi";
import { Elysia } from "elysia";

import { adminDownloadsRoutes } from "./admin-downloads.routes";

interface OpenApiDocument {
	paths?: Record<string, { delete?: { responses?: Record<string, unknown> } } | undefined> | undefined;
}

test("DELETE /admin/downloads/:jobId documents the admin guard errors", async () => {
	const app = new Elysia().use(openapi({ path: "/openapi" })).use(new Elysia({ prefix: "/v1/admin" }).use(adminDownloadsRoutes));
	const response = await app.handle(new Request("http://localhost/openapi/json"));
	const document = (await response.json()) as OpenApiDocument;
	const responses = document.paths?.["/v1/admin/downloads/{jobId}"]?.delete?.responses ?? {};

	expect(Object.keys(responses).toSorted()).toEqual(["204", "400", "401", "403", "404", "429"]);
});
