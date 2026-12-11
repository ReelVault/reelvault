// awaits: sequential-file — the catalog and watchlist rows are written before each read
import { afterEach, beforeEach, expect, test } from "bun:test";
import { clearPolicyState, insertPolicyProfiles } from "../../../../tests/helpers/kids-policy.fixture";
import { chunksOf, insertLargeMovieCatalog, LARGE_LIST_SIZE } from "../../../../tests/helpers/large-list.fixture";
import { insertWatchlist } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { watchlistService } from "./watchlist.service";

const { client } = useTestDatabase();
const PAGE_LIMIT = 50;
/** Half of the fixture is PG (allowed by the Kids policy), half is R. */
const ALLOWED_TOTAL = 5_300;

beforeEach(async () => {
	await insertPolicyProfiles(client());
});

afterEach(clearPolicyState);

async function seedWatchlist(profileId: string): Promise<Set<string>> {
	const { allMetadataIds, allowedMetadataIds } = await insertLargeMovieCatalog(client());
	const base = Date.UTC(2026, 0, 1);
	const rows = allMetadataIds.map((metadataId, index) => ({
		profileId,
		metadataId,
		createdAt: new Date(base + index * 1_000),
		updatedAt: new Date(base + index * 1_000),
	}));
	for (const chunk of chunksOf(rows)) await insertWatchlist(client(), chunk);

	return new Set(allowedMetadataIds);
}

test("a restricted watchlist pages past the old offset ceiling and counts only allowed titles", async () => {
	const allowed = await seedWatchlist("profile-kids");
	const query = { page: 1, limit: PAGE_LIMIT, sortBy: "createdAt" as const, sortOrder: "desc" as const };

	const first = await watchlistService.getAll(query, "profile-kids");

	expect(first.total).toBe(ALLOWED_TOTAL);
	expect(first.data).toHaveLength(PAGE_LIMIT);
	expect(first.data.every((item) => allowed.has(item.metadataId))).toBeTrue();
	expect(first.hasMore).toBeTrue();

	const second = await watchlistService.getAll({ ...query, page: 2 }, "profile-kids");

	expect(second.total).toBe(ALLOWED_TOTAL);
	expect(second.data).toHaveLength(PAGE_LIMIT);
	expect(second.data.every((item) => allowed.has(item.metadataId))).toBeTrue();

	const firstPageIds = new Set(first.data.map((item) => item.metadataId));
	expect(second.data.filter((item) => firstPageIds.has(item.metadataId))).toEqual([]);

	const repeated = await watchlistService.getAll({ ...query, page: 2 }, "profile-kids");
	expect(repeated.data.map((item) => item.metadataId)).toEqual(second.data.map((item) => item.metadataId));
});

test("an unrestricted watchlist still sees every stored row", async () => {
	await seedWatchlist("profile-adult");

	const page = await watchlistService.getAll({ page: 1, limit: PAGE_LIMIT }, "profile-adult");

	expect(page.total).toBe(LARGE_LIST_SIZE);
	expect(page.data).toHaveLength(PAGE_LIMIT);
});
