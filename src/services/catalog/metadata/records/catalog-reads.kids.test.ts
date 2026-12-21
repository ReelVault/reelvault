// awaits: sequential-file — the catalog rows and ratings are written before each read
import { afterEach, beforeEach, expect, test } from "bun:test";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { clearCountCache } from "@/integrations/drizzle-orm/query/table-access/row-count.cache";
import { resolveProfilePolicy } from "@/services/users/profiles/profile-policy.service";

import { clearPolicyState, insertPolicyProfiles, RESTRICTED_PROFILE_IDS } from "../../../../../tests/helpers/kids-policy.fixture";
import { countStatements } from "../../../../../tests/helpers/statement-count.helper";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { getAll, getById, getFacets, getSimilar } from "./catalog-reads.reader";
import { clearDefaultFacetCache } from "./facets.cache";

const db = useTestDatabase();

beforeEach(async () => {
	clearCountCache();
	clearDefaultFacetCache();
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

test("a detail request reuses the title visibility verdict for its similar read", async () => {
	await resolveProfilePolicy("profile-kids");
	const titleVerdicts = new Map<string, boolean>();

	const { result, statements } = await countStatements(db.sqlite(), async () => {
		const detail = await getById("movie-g", undefined, "profile-kids", titleVerdicts);
		const similar = await getSimilar("movie-g", { limit: 12 }, "profile-kids", titleVerdicts);

		return { detail, similar };
	});

	expect(result.detail.id).toBe("movie-g");
	expect(result.similar.data.map((item) => item.id)).toEqual([]);
	// One rating read for the title, the detail row, the source-trait read, the crew-weight read and the ranked fallback page.
	expect(statements).toHaveLength(5);
	expect(titleVerdicts.get("movie-g")).toBe(true);
	expect(titleVerdicts.size).toBe(1);
});

test("a reused verdict map still refuses a different hidden title", async () => {
	await resolveProfilePolicy("profile-kids");
	const titleVerdicts = new Map<string, boolean>();
	await getById("movie-g", undefined, "profile-kids", titleVerdicts);

	await expect(getSimilar("movie-r", undefined, "profile-kids", titleVerdicts)).rejects.toMatchObject({
		category: "not_found",
		code: "entity.not_found",
		params: { entityType: "Metadata", entityId: "movie-r" },
	});
});
