import { describe, expect, test } from "bun:test";
import { openapi } from "@elysiajs/openapi";
import { Elysia } from "elysia";
import { apiRouter } from "@/api/routes/api.routes";

interface Operation {
	operationId?: string;
	description?: string;
	tags?: string[];
	responses?: Record<string, unknown>;
}

interface OpenApiDocument {
	paths?: Record<string, Record<string, Operation>>;
}

const METHODS = ["get", "post", "put", "patch", "delete"];

async function publishedOperations(): Promise<Array<{ key: string; operation: Operation }>> {
	const app = new Elysia().use(openapi({ path: "/openapi" })).use(apiRouter);
	const document = (await (await app.handle(new Request("http://localhost/openapi/json"))).json()) as OpenApiDocument;

	return Object.entries(document.paths ?? {}).flatMap(([path, item]) =>
		METHODS.filter((method) => item[method] !== undefined).map((method) => ({
			key: `${method.toUpperCase()} ${path}`,
			operation: item[method] ?? {},
		})),
	);
}

/** Clients and integrations are generated from the published document, so every operation has to be named and described in it. */
describe("published OpenAPI document", () => {
	test("every operation has a unique operationId", async () => {
		const operations = await publishedOperations();
		const unnamed = operations.filter(({ operation }) => !operation.operationId).map(({ key }) => key);
		const seen = new Map<string, string>();
		const clashes: string[] = [];
		for (const { key, operation } of operations) {
			const id = operation.operationId ?? "";
			const first = seen.get(id);
			if (first !== undefined) clashes.push(`${id}: ${first} and ${key}`);
			seen.set(id, key);
		}

		expect({ unnamed, clashes }).toEqual({ unnamed: [], clashes: [] });
	});

	test("every operation has a description, a tag and a success response", async () => {
		const operations = await publishedOperations();
		const incomplete = operations
			.filter(({ operation }) => {
				const hasSuccess = Object.keys(operation.responses ?? {}).some((status) => status.startsWith("2"));

				return !(operation.description && (operation.tags?.length ?? 0) > 0 && hasSuccess);
			})
			.map(({ key }) => key);

		expect(incomplete).toEqual([]);
	});

	test("a route a developer named keeps its id, an unnamed one gets the method and path", async () => {
		const operations = await publishedOperations();
		const ids = new Map(operations.map(({ key, operation }) => [key, operation.operationId]));

		expect(ids.get("GET /v1/me/downloads/{jobId}")).toBe("getMeDownload");
		expect(ids.get("POST /v1/me/downloads/{jobId}/cancel")).toBe("postV1MeDownloadsByJobIdCancel");
	});
});
