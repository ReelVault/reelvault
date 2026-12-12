// awaits: sequential-file — the profiles and ratings are written before each read
import { afterEach, beforeEach, expect, test } from "bun:test";
import {
	clearPolicyState,
	insertPolicyProfiles,
	POLICY_PROFILE_IDS,
	RESTRICTED_PROFILE_IDS,
} from "../../../../tests/helpers/kids-policy.fixture";
import { insertMetadata, insertWatchlist } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { watchlistService } from "./watchlist.service";

const { client } = useTestDatabase();

beforeEach(async () => {
	await insertPolicyProfiles(client());
	await insertMetadata(client(), [
		{ id: "movie-g", stableKey: "movie-g", title: "G", type: "movie", releaseDate: "2020-01-01", contentRating: "G" },
		{ id: "movie-r", stableKey: "movie-r", title: "R", type: "movie", releaseDate: "2020-01-01", contentRating: "R" },
	]);
	for (const profileId of POLICY_PROFILE_IDS) {
		await insertWatchlist(client(), [
			{ profileId, metadataId: "movie-r", createdAt: new Date("2026-01-01T00:00:00Z") },
			{ profileId, metadataId: "movie-g", createdAt: new Date("2026-01-02T00:00:00Z") },
		]);
	}
});

afterEach(clearPolicyState);

test("a restricted watchlist hides R-rated titles and recomputes its total", async () => {
	for (const profileId of RESTRICTED_PROFILE_IDS) {
		const page = await watchlistService.getAll({}, profileId);

		expect(page.data.map((item) => item.metadataId)).toEqual(["movie-g"]);
		expect(page.counts).toEqual({ movie: 1, tv_show: 0 });
		expect(page.total).toBe(1);
	}

	const adult = await watchlistService.getAll({}, "profile-adult");

	expect(adult.data.map((item) => item.metadataId).toSorted()).toEqual(["movie-g", "movie-r"]);
	expect(adult.counts).toEqual({ movie: 2, tv_show: 0 });
	expect(adult.total).toBe(2);
});

test("fields and a small limit cannot surface the excluded title", async () => {
	const projected = await watchlistService.getAll({ fields: "id", limit: 1, sortBy: "createdAt", sortOrder: "asc" }, "profile-kids");
	const hydrated = await watchlistService.getAll(
		{ fields: "id", hydrate: true, limit: 1, sortBy: "createdAt", sortOrder: "asc" },
		"profile-kids",
	);
	const adult = await watchlistService.getAll({ limit: 1, sortBy: "createdAt", sortOrder: "asc" }, "profile-adult");

	expect(projected.data).toHaveLength(1);
	expect(projected.data[0]).not.toHaveProperty("metadataId");
	expect(projected.counts).toEqual({ movie: 1, tv_show: 0 });
	expect(projected.total).toBe(1);
	expect(hydrated.data).toHaveLength(1);
	expect(hydrated.counts).toEqual({ movie: 1, tv_show: 0 });
	expect(hydrated.data[0]).toMatchObject({ metadata: { id: "movie-g" } });
	expect(adult.data.map((item) => item.metadataId)).toEqual(["movie-r"]);
});
