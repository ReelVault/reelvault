// awaits: sequential-file — the profiles, files and plays are written before each read
import { afterEach, beforeEach, expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { clearCountCache } from "@/integrations/drizzle-orm/query/table-access/row-count.cache";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";

import {
	clearPolicyState,
	insertPolicyProfiles,
	POLICY_PROFILE_IDS,
	RESTRICTED_PROFILE_IDS,
} from "../../../../tests/helpers/kids-policy.fixture";
import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { insertWatchedHistory } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { watchedHistoryService } from "./watched-history.service";

const { client } = useTestDatabase();

let fileR = "";
let fileG = "";

beforeEach(async () => {
	clearCountCache();
	watchedHistoryService.clearCache();
	await insertPolicyProfiles(client());

	fileR = await insertMovieMediaFile(client(), "/media/r-rated.mkv", "movie-r");
	fileG = await insertMovieMediaFile(client(), "/media/u-rated.mkv", "movie-g");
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
	watchedHistoryService.clearCache();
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

test("a restricted insight page excludes a title above the ceiling", async () => {
	const kids = await watchedHistoryService.getInsights("all", "profile-kids");
	const adult = await watchedHistoryService.getInsights("all", "profile-adult");

	expect(kids.totalMinutes).toBe(10);
	expect(kids.titlesWatched).toBe(1);
	expect(kids.topMovies.map((movie) => movie.title)).toEqual(["movie-g"]);
	expect(adult.totalMinutes).toBe(20);
	expect(adult.topMovies.map((movie) => movie.title).toSorted()).toEqual(["movie-g", "movie-r"]);
});

test("a page cached before the ceiling was tightened never serves a now-hidden title", async () => {
	expect((await watchedHistoryService.getInsights("all", "profile-adult")).totalMinutes).toBe(20);

	await client().update(schema.profiles).set({ policyId: "policy-kids" }).where(eq(schema.profiles.id, "profile-adult"));
	profilesRepository.invalidateCached("profile-adult");

	expect((await watchedHistoryService.getInsights("all", "profile-adult")).totalMinutes).toBe(10);
});

test("a restricted wrapped page excludes a title above the ceiling", async () => {
	const year = 2019;
	for (const profileId of POLICY_PROFILE_IDS) {
		await insertWatchedHistory(client(), [
			{
				id: `${profileId}-wrapped-r`,
				mediaFileId: fileR,
				profileId,
				durationWatched: 1200,
				isFullWatch: false,
				watchedAt: new Date(year, 5, 15, 12),
				createdAt: new Date(),
				updatedAt: new Date(),
			},
			{
				id: `${profileId}-wrapped-g`,
				mediaFileId: fileG,
				profileId,
				durationWatched: 600,
				isFullWatch: false,
				watchedAt: new Date(year, 5, 16, 12),
				createdAt: new Date(),
				updatedAt: new Date(),
			},
		]);
	}

	const kids = await watchedHistoryService.getWrapped(year, "profile-kids");
	const adult = await watchedHistoryService.getWrapped(year, "profile-adult");

	expect(kids.totalMinutes).toBe(10);
	expect(kids.titlesWatched).toBe(1);
	expect(kids.moviesWatchedCount).toBe(1);
	expect(kids.topMovie).toMatchObject({ id: "movie-g", title: "movie-g" });
	expect(adult.totalMinutes).toBe(30);
	expect(adult.moviesWatchedCount).toBe(2);
});
