// awaits: sequential-file — the catalog rows and ratings are written before each read
import { afterEach, beforeEach, expect, test } from "bun:test";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { clearCountCache } from "@/integrations/drizzle-orm/query/table-access/row-count.cache";
import {
	clearPolicyState,
	insertPolicyProfiles,
	RESTRICTED_PROFILE_IDS,
	setKidsCeiling,
} from "../../../../../tests/helpers/kids-policy.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { getAll, getById, getFacets } from "./catalog-reads.reader";
import { clearDefaultFacetCache } from "./facets.cache";

const db = useTestDatabase();

beforeEach(async () => {
	clearCountCache();
	clearDefaultFacetCache();
	setKidsCeiling();
	const client = db.client();
	await insertPolicyProfiles(client);
	await client.insert(schema.metadata).values([
		{
			id: "movie-g",
			stableKey: "movie-g",
			title: "Allowed G",
			type: "movie",
			releaseDate: "2020-01-01",
			contentRating: "G",
			latestMediaCreatedAt: new Date(1_000_000),
		},
		{
			id: "movie-r",
			stableKey: "movie-r",
			title: "Excluded R",
			type: "movie",
			releaseDate: "2020-01-01",
			contentRating: "R",
			latestMediaCreatedAt: new Date(2_000_000),
		},
	]);
});

afterEach(() => {
	clearPolicyState();
	clearCountCache();
	clearDefaultFacetCache();
});

test("a restricted catalog page and its total exclude titles above the ceiling", async () => {
	for (const profileId of RESTRICTED_PROFILE_IDS) {
		const page = await getAll({}, profileId);

		expect(page.data.map((item) => item.id)).toEqual(["movie-g"]);
		expect(page.total).toBe(1);
	}

	const adult = await getAll({}, "profile-adult");

	expect(adult.data.map((item) => item.id).toSorted()).toEqual(["movie-g", "movie-r"]);
	expect(adult.total).toBe(2);
});

test("field projection and a small limit cannot surface an excluded title", async () => {
	const page = await getAll({ fields: "id,title", limit: 1 }, "profile-kids");

	expect(page.data.map((item) => item.id)).toEqual(["movie-g"]);
	expect(page.total).toBe(1);
});

test("facet counts are taken from the ceiling-filtered catalog", async () => {
	const kids = await getFacets({ facets: "type" }, "profile-kids");
	const adult = await getFacets({ facets: "type" }, "profile-adult");

	expect(kids.type?.movie?.count).toBe(1);
	expect(adult.type?.movie?.count).toBe(2);
});

test("an excluded title cannot be read directly by id", async () => {
	await expect(getById("movie-r", undefined, "profile-kids")).rejects.toMatchObject({
		code: "entity.not_found",
		params: { entityType: "Metadata", entityId: "movie-r" },
	});
	expect((await getById("movie-r", undefined, "profile-adult")).id).toBe("movie-r");
});
