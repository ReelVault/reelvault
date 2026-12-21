import { beforeEach, describe, expect, test } from "bun:test";

import { schema } from "@/integrations/drizzle-orm/database.schema";

import { insertGenres, insertMetadata } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { clearGroupsCache, readOptionalGroups } from "./grouping.reader";

const db = useTestDatabase();

// The cache is process-wide; another case's groups must never answer this one.
beforeEach(clearGroupsCache);

/** Two titles, each in its own genre, so a recomputed aggregate visibly differs from the cached one. */
async function seedTwoGenres(): Promise<void> {
	const client = db.client();
	await insertGenres(client, [
		{ id: "g-1", stableKey: "drama", name: "Drama" },
		{ id: "g-2", stableKey: "comedy", name: "Comedy" },
	]);
	await insertMetadata(client, { id: "m-1", stableKey: "m-1", title: "One", type: "movie", releaseDate: "2020-01-01" });
	await client.insert(schema.metadataGenres).values({ metadataId: "m-1", genreId: "g-1" });
}

describe("group aggregate cache", () => {
	test("reuses the groups of an identical filter signature for 10 s", async () => {
		await seedTwoGenres();

		const first = await readOptionalGroups(undefined, "genre", "same-filter");
		expect(first).toEqual([{ key: "g-1", label: "Drama", count: 1 }]);

		// A write between the two calls is invisible until the TTL runs out:
		// group counts may trail a write by up to 10 s, like the page count.
		const client = db.client();
		await insertMetadata(client, { id: "m-2", stableKey: "m-2", title: "Two", type: "movie", releaseDate: "2020-01-02" });
		await client.insert(schema.metadataGenres).values({ metadataId: "m-2", genreId: "g-2" });

		expect(await readOptionalGroups(undefined, "genre", "same-filter")).toEqual(first);
	});

	test("a different filter signature does not reuse another request's groups", async () => {
		await seedTwoGenres();
		expect(await readOptionalGroups(undefined, "genre", "filter-a")).toEqual([{ key: "g-1", label: "Drama", count: 1 }]);

		const client = db.client();
		await insertMetadata(client, { id: "m-2", stableKey: "m-2", title: "Two", type: "movie", releaseDate: "2020-01-02" });
		await client.insert(schema.metadataGenres).values({ metadataId: "m-2", genreId: "g-2" });

		expect(await readOptionalGroups(undefined, "genre", "filter-b")).toEqual([
			{ key: "g-1", label: "Drama", count: 1 },
			{ key: "g-2", label: "Comedy", count: 1 },
		]);
	});

	test("an ungrouped request reads nothing", async () => {
		expect(await readOptionalGroups(undefined, "none", "any-filter")).toBeUndefined();
	});
});
