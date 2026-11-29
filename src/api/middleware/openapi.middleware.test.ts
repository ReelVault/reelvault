import { describe, expect, test } from "bun:test";
import openapi from "@elysiajs/openapi";
import Elysia from "elysia";
import { compressionMiddleware } from "@/api/middleware/compression.middleware";
import { openApiDocumentation, openapiMiddleware } from "@/api/middleware/openapi.middleware";
import { apiRouter } from "@/api/routes/api.routes";
import { serverConfig } from "@/config/server/server.config";

const specUrl = `http://localhost${serverConfig.api.openapi.path}/json`;
const STRONG_ETAG_PATTERN = /^"[0-9a-f]{64}"$/;

function cachedApp() {
	return new Elysia().use(compressionMiddleware).use(openapiMiddleware).use(apiRouter);
}

function dynamicApp() {
	return new Elysia().use(openapi({ path: serverConfig.api.openapi.path, documentation: openApiDocumentation })).use(apiRouter);
}

describe("published OpenAPI document", () => {
	test("revalidates a repeated spec request to a body-less 304", async () => {
		const app = cachedApp();
		const first = await app.handle(new Request(specUrl));

		expect(first.status).toBe(200);
		const etag = first.headers.get("ETag");
		expect(etag).toMatch(STRONG_ETAG_PATTERN);
		expect(first.headers.get("Cache-Control")).toBe("public, max-age=3600");

		const second = await app.handle(new Request(specUrl, { headers: { "If-None-Match": etag ?? "" } }));
		expect(second.status).toBe(304);
		expect(await second.text()).toBe("");
	});

	test("serves the same document as a freshly generated plugin", async () => {
		const cached = await cachedApp().handle(new Request(specUrl));
		const dynamic = await dynamicApp().handle(new Request(specUrl));

		expect(await cached.json()).toEqual(await dynamic.json());
	});
});
