// awaits: sequential-file — the profiles, files and plays are written before each read
import { afterEach, beforeEach, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { clearCountCache } from "@/integrations/drizzle-orm/query/table-access/row-count.cache";
import {
	clearPolicyState,
	insertPolicyProfiles,
	POLICY_PROFILE_IDS,
	RESTRICTED_PROFILE_IDS,
	setKidsCeiling,
} from "../../../tests/helpers/kids-policy.fixture";
import { insertMovieMediaFile } from "../../../tests/helpers/media.fixture";
import { insertWatchedHistory } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { watchedHistoryService } from "./watched-history.service";

const { client } = useTestDatabase();

beforeEach(async () => {
	clearCountCache();
	setKidsCeiling();
	await insertPolicyProfiles(client());

	const fileR = await insertMovieMediaFile(client(), "/media/r-rated.mkv", "movie-r");
	const fileG = await insertMovieMediaFile(client(), "/media/u-rated.mkv", "movie-g");
	await client().update(schema.metadata).set({ contentRating: "R" }).where(eq(schema.metadata.id, "movie-r"));
	await client().update(schema.metadata).set({ contentRating: "G" }).where(eq(schema.metadata.id, "movie-g"));

	for (const profileId of POLICY_PROFILE_IDS) {
		await insertWatchedHistory(client(), [
			{
				id: `${profileId}-r`,
				mediaFileId: fileR,
				profileId,
				durationWatched: 600,
				isFullWatch: false,
				watchedAt: new Date("2026-01-01T00:00:00Z"),
				createdAt: new Date(),
				updatedAt: new Date(),
			},
			{
				id: `${profileId}-g`,
				mediaFileId: fileG,
				profileId,
				durationWatched: 600,
				isFullWatch: false,
				watchedAt: new Date("2026-01-02T00:00:00Z"),
				createdAt: new Date(),
				updatedAt: new Date(),
			},
		]);
	}
});

afterEach(() => {
	clearPolicyState();
	clearCountCache();
});

test("a restricted history hides R-rated plays and recomputes its total", async () => {
	for (const profileId of RESTRICTED_PROFILE_IDS) {
		const page = await watchedHistoryService.getAll({}, profileId);

		expect(page.data.map((row) => row.metadata.id)).toEqual(["movie-g"]);
		expect(page.total).toBe(1);
	}

	const adult = await watchedHistoryService.getAll({}, "profile-adult");

	expect(adult.data.map((row) => row.metadata.id).toSorted()).toEqual(["movie-g", "movie-r"]);
	expect(adult.total).toBe(2);
});

test("fields and a small limit cannot surface the excluded play", async () => {
	const kids = await watchedHistoryService.getAll(
		{ fields: "id,metadata.id", limit: 1, sortBy: "watchedAt", sortOrder: "asc" },
		"profile-kids",
	);
	const adult = await watchedHistoryService.getAll({ limit: 1, sortBy: "watchedAt", sortOrder: "asc" }, "profile-adult");

	expect(kids.data).toEqual([{ id: "profile-kids-g", metadata: { id: "movie-g" } }]);
	expect(kids.total).toBe(1);
	expect(adult.data[0]?.metadata.id).toBe("movie-r");
});
