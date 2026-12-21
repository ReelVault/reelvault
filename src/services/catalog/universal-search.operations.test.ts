import { afterEach, expect, test } from "bun:test";

import { rejectPluginOperation } from "@reelvault/sdk/plugin";

import { pluginOperationBus } from "@/system/extensions/plugin.operations";

import { insertCompanies, insertGenres } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { searchUniversal } from "./universal-search.service";

const db = useTestDatabase();
const unsubscribes: Array<() => void> = [];

afterEach(() => {
	for (const unsubscribe of unsubscribes.splice(0)) unsubscribe();
});

async function seedMatrixCatalog() {
	await insertGenres(db.client(), [{ id: "genre-1", stableKey: "genre:matrix", name: "Matrix Genre" }]);
	await insertCompanies(db.client(), [{ id: "company-1", stableKey: "company:matrix", name: "Matrix Studios" }]);
}

test("returns the same ranked page and envelope when no plugin intercepts search", async () => {
	await seedMatrixCatalog();

	const page = await searchUniversal({ q: "  matrix  ", types: "genre,company", page: 1, limit: 10 });

	expect(page.data.map((hit) => [hit.type, hit.id, hit.title])).toEqual([
		["genre", "genre-1", "Matrix Genre"],
		["company", "company-1", "Matrix Studios"],
	]);
	expect(page).toMatchObject({ page: 1, limit: 10, total: 2, totalPages: 1, hasMore: false });
});

test("searches with the query and types a before handler rewrote", async () => {
	await seedMatrixCatalog();
	unsubscribes.push(
		pluginOperationBus.register({
			pluginId: "org.example.search-rewrite",
			id: "search.query",
			phase: "before",
			handler: (input) => ({ ...input, q: "matrix", types: ["company"] }),
		}),
	);

	const page = await searchUniversal({ q: "studios", types: "genre", page: 1, limit: 10 });

	expect(page.data.map((hit) => hit.id)).toEqual(["company-1"]);
	expect(page.total).toBe(1);
});

test("projects the fields of a page a before handler rewrote", async () => {
	await seedMatrixCatalog();
	unsubscribes.push(
		pluginOperationBus.register({
			pluginId: "org.example.search-project",
			id: "search.query",
			phase: "before",
			handler: (input) => ({ ...input, q: "matrix", types: ["genre"] }),
		}),
	);

	const page = await searchUniversal({ q: "studios", fields: "id,title" });

	expect(Object.keys(page.data[0] ?? {})).toEqual(["id", "title"]);
	expect(page.data[0]?.id).toBe("genre-1");
	expect(page.data[0]?.title).toBe("Matrix Genre");
});

test("projects the fields a before handler changed them to", async () => {
	await seedMatrixCatalog();
	unsubscribes.push(
		pluginOperationBus.register({
			pluginId: "org.example.search-project-changed",
			id: "search.query",
			phase: "before",
			handler: (input) => ({ ...input, fields: "id" }),
		}),
	);

	const page = await searchUniversal({ q: "matrix", fields: "id,title" });

	expect(Object.keys(page.data[0] ?? {})).toEqual(["id"]);
	expect(page.data[0]?.id).toBe("genre-1");
});

test("returns the reordered page and extra hit an after handler supplied", async () => {
	await seedMatrixCatalog();
	unsubscribes.push(
		pluginOperationBus.register({
			pluginId: "org.example.search-after",
			id: "search.query",
			phase: "after",
			handler: (_input, output) => ({
				...output,
				data: [{ type: "movie", id: "injected", title: "Injected Hit" }, ...output.data.toReversed()],
				total: (output.total ?? 0) + 1,
			}),
		}),
	);

	const page = await searchUniversal({ q: "matrix", types: "genre,company", page: 1, limit: 10 });

	expect(page.data.map((hit) => hit.id)).toEqual(["injected", "company-1", "genre-1"]);
	expect(page.total).toBe(3);
});

test("refuses a before handler that returns an unsupported result type", async () => {
	unsubscribes.push(
		pluginOperationBus.register({
			pluginId: "org.example.search-bad-type",
			id: "search.query",
			phase: "before",
			handler: () => ({ q: "matrix", types: ["alien"] }),
		}),
	);

	await expect(searchUniversal({ q: "matrix" })).rejects.toMatchObject({
		category: "validation",
		code: "validation.invalid_search_type",
	});
});

test.each([
	{ name: "a one-character query", changes: { q: "m" }, field: "q" },
	{ name: "a zero page", changes: { page: 0 }, field: "page" },
	{ name: "a negative limit", changes: { limit: -1 }, field: "limit" },
])("refuses a before handler that returns $name", async ({ changes, field }) => {
	unsubscribes.push(
		pluginOperationBus.register({
			pluginId: "org.example.search-bad-input",
			id: "search.query",
			phase: "before",
			handler: (input) => ({ ...input, ...changes }),
		}),
	);

	await expect(searchUniversal({ q: "matrix" })).rejects.toMatchObject({
		category: "validation",
		code: "validation.search_query_invalid",
		params: { field },
	});
});

test("refuses an after handler output that violates the response schema", async () => {
	await seedMatrixCatalog();
	unsubscribes.push(
		pluginOperationBus.register({
			pluginId: "org.example.search-bad-output",
			id: "search.query",
			phase: "after",
			handler: (_input, output) => {
				const leaked = { type: "movie" as const, id: "leak", title: "Leak", overview: "raw row" };

				return { ...output, data: [leaked] };
			},
		}),
	);

	await expect(searchUniversal({ q: "matrix" })).rejects.toMatchObject({
		category: "validation",
		code: "validation.search_response_invalid",
	});
});

test("maps a plugin rejection to the stable forbidden code", async () => {
	unsubscribes.push(
		pluginOperationBus.register({
			pluginId: "org.example.search-reject",
			id: "search.query",
			phase: "before",
			handler: () => rejectPluginOperation("blocked by policy"),
		}),
	);

	await expect(searchUniversal({ q: "matrix" })).rejects.toMatchObject({
		category: "forbidden",
		code: "plugin.operation_rejected",
	});
});

test("restores the original result after a before handler unsubscribes", async () => {
	await seedMatrixCatalog();
	const unsubscribe = pluginOperationBus.register({
		pluginId: "org.example.search-once",
		id: "search.query",
		phase: "before",
		handler: (input) => ({ ...input, q: "nomatch" }),
	});
	unsubscribes.push(unsubscribe);

	const blocked = await searchUniversal({ q: "matrix" });
	unsubscribe();
	const restored = await searchUniversal({ q: "matrix" });

	expect(blocked.data).toEqual([]);
	expect(restored.data.map((hit) => hit.id)).toEqual(["genre-1", "company-1"]);
});
