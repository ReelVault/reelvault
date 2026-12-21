import { describe, expect, test } from "bun:test";

import { openapi } from "@elysiajs/openapi";
import { Elysia } from "elysia";

import { apiRouter } from "@/api/routes/api.routes";

interface OperationSchema {
	required?: string[];
	properties?: Record<string, { type?: string | string[]; anyOf?: unknown[] }>;
}

interface OpenApiDocument {
	paths?: Record<string, { get?: { responses?: Record<string, { content?: Record<string, { schema?: OperationSchema }> }> } }>;
}

/** External integrations build against the published document, so the two-factor responses must be in it. */
describe("OpenAPI document", () => {
	test("the two-factor status documents its backup-code count, which may be null", async () => {
		const app = new Elysia().use(openapi({ path: "/openapi" })).use(apiRouter);
		const response = await app.handle(new Request("http://localhost/openapi/json"));
		const document = (await response.json()) as OpenApiDocument;

		const schema = document.paths?.["/v1/me/two-factor"]?.get?.responses?.["200"]?.content?.["application/json"]?.schema;

		expect(schema?.required).toEqual(["enabled", "backupCodesRemaining"]);
		expect(schema?.properties?.backupCodesRemaining?.type).toEqual(["integer", "null"]);
	});
});
