import { beforeEach, describe, expect, test } from "bun:test";
import { and, eq } from "drizzle-orm";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { buildWhereConditions } from "@/integrations/drizzle-orm/query/parsing/query.parser";
import { clearCountCache } from "@/integrations/drizzle-orm/query/table-access/row-count.cache";
import { explainQueryPlan } from "../../../tests/helpers/query-plan.helper";
import { insertMetadata, insertProfiles, insertUsers, insertWatchlist } from "../../../tests/helpers/rows.fixture";
import { SEARCH_TITLE_ROWS } from "../../../tests/helpers/search-titles.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { type WatchlistRepositoryFilters, watchlistQueryMap, watchlistRepository } from "./watchlist.repository";

const db = useTestDatabase();

beforeEach(async () => {
	clearCountCache();
	const client = db.client();
	await insertUsers(client, [
		{ id: "user-1", name: "One", email: "one@example.test", emailVerified: true },
		{ id: "user-2", name: "Two", email: "two@example.test", emailVerified: true },
	]);
	await insertProfiles(client, [
		{ id: "profile-1", userId: "user-1", name: "Main" },
		{ id: "profile-2", userId: "user-2", name: "Other" },
	]);
	await insertMetadata(client, [
		...SEARCH_TITLE_ROWS,
		{ id: "m-unowned", stableKey: "m-unowned", title: "Star Unowned", type: "movie", releaseDate: "2024-01-01" },
		{ id: "m-foreign", stableKey: "m-foreign", title: "Star Foreign", type: "movie", releaseDate: "2025-01-01" },
	]);
	await insertWatchlist(client, [
		{ id: "w-voyage", profileId: "profile-1", metadataId: "m-star-voyage", createdAt: new Date(30_000), updatedAt: new Date(30_000) },
		{ id: "w-series", profileId: "profile-1", metadataId: "m-star-series", createdAt: new Date(25_000), updatedAt: new Date(25_000) },
		{ id: "w-starfall", profileId: "profile-1", metadataId: "m-starfall", createdAt: new Date(20_000), updatedAt: new Date(20_000) },
		{ id: "w-harbor", profileId: "profile-1", metadataId: "m-harbor", createdAt: new Date(10_000), updatedAt: new Date(10_000) },
		{ id: "w-foreign", profileId: "profile-2", metadataId: "m-foreign", createdAt: new Date(40_000), updatedAt: new Date(40_000) },
	]);
});

function qFilterQuery(term: string) {
	const filters: WatchlistRepositoryFilters = { q: term };

	return db
		.client()
		.select({ id: schema.watchlist.id })
		.from(schema.watchlist)
		.where(and(eq(schema.watchlist.profileId, "profile-1"), buildWhereConditions(filters, watchlistQueryMap.filters)))
		.toSQL();
}

describe("watchlist q search", () => {
	test("matches movie and series title prefixes and an original title through FTS", async () => {
		const prefix = await watchlistRepository.findPage({ profileId: "profile-1", q: "Star", limit: 10 });

		expect(prefix.data.map((row) => row.metadataId)).toEqual(["m-star-voyage", "m-star-series", "m-starfall"]);
		expect(prefix.total).toBe(3);

		const original = await watchlistRepository.findPage({ profileId: "profile-1", q: "Viaje", limit: 10 });

		expect(original.data.map((row) => row.metadataId)).toEqual(["m-star-voyage"]);
		expect(original.total).toBe(1);
	});

	test("matches an exact metadata id when no title token does", async () => {
		const page = await watchlistRepository.findPage({ profileId: "profile-1", q: "m-harbor", limit: 10 });

		expect(page.data.map((row) => row.metadataId)).toEqual(["m-harbor"]);
		expect(page.total).toBe(1);
	});

	test("returns only the profile's watchlist rows even when the catalog has other matches", async () => {
		const own = await watchlistRepository.findPage({ profileId: "profile-1", q: "Star", limit: 10 });
		const other = await watchlistRepository.findPage({ profileId: "profile-2", q: "Star", limit: 10 });

		expect(own.data.map((row) => row.metadataId)).toEqual(["m-star-voyage", "m-star-series", "m-starfall"]);
		expect(own.total).toBe(3);
		expect(other.data.map((row) => row.metadataId)).toEqual(["m-foreign"]);
		expect(other.total).toBe(1);
	});

	test("a whitespace-only q returns no rows instead of the whole watchlist", async () => {
		const page = await watchlistRepository.findPage({ profileId: "profile-1", q: "   ", limit: 10 });

		expect(page.data).toEqual([]);
		expect(page.total).toBe(0);
	});
});

describe("watchlist q plan", () => {
	test("q emits an FTS5 candidate query and no LIKE scan", () => {
		const query = qFilterQuery("Star");

		expect(query.sql).toContain("metadata_fts MATCH");
		expect(query.sql).not.toContain("LIKE");

		const plan = explainQueryPlan(db.sqlite(), query.sql, query.params);

		expect(plan).toContain("metadata_fts");
	});
});
