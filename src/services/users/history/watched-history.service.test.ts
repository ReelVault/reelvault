import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";

import { clearPolicyState, UP_TO_PG } from "../../../../tests/helpers/kids-policy.fixture";
import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import {
	insertMetadataCast,
	insertPeople,
	insertProfilePolicies,
	insertProfiles,
	insertUsers,
	insertWatchedHistory,
	selectPlaybackProgress,
	selectWatchedHistory,
	updateMediaFileDuration,
} from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { watchedHistoryService } from "./watched-history.service";

// Media files, playback progress and watched history run against the migrated test database.
const db = useTestDatabase();

beforeEach(async () => {
	await insertUsers(db.client(), { id: "user-1", name: "Alice", email: "alice@example.test", emailVerified: true });
	await insertProfiles(db.client(), { id: "profile-1", userId: "user-1", name: "Main" });
	// The insight caches are module-scope and outlive each test's fresh database.
	watchedHistoryService.clearCache("profile-1");
});

/** A 600-second movie file, so a full watch stores a position and a duration of 600. */
async function seedMovieFile(): Promise<string> {
	const fileId = await insertMovieMediaFile(db.client(), "/media/Watched (2020)/watched.mkv", "meta-1");
	await updateMediaFileDuration(db.client(), fileId, 600);

	return fileId;
}

/** One play of a distinct title at an exact day offset from now. */
async function seedPlay(id: string, daysAgo: number, durationWatched: number): Promise<void> {
	const fileId = await insertMovieMediaFile(db.client(), `/media/${id}.mkv`, id);
	await insertWatchedHistory(db.client(), {
		id,
		mediaFileId: fileId,
		profileId: "profile-1",
		durationWatched,
		isFullWatch: false,
		watchedAt: new Date(Date.now() - daysAgo * 86_400_000),
		createdAt: new Date(),
		updatedAt: new Date(),
	});
}

describe("WatchedHistoryService getInsights", () => {
	test("throws UnauthorizedError when profileId is missing", async () => {
		await expect(watchedHistoryService.getInsights("30d", undefined)).rejects.toMatchObject({
			category: "unauthorized",
			code: "auth.profile_required",
		});
	});

	test("counts a play inside the selected range", async () => {
		const fileId = await seedMovieFile();
		await insertWatchedHistory(db.client(), {
			id: "play-in-range",
			mediaFileId: fileId,
			profileId: "profile-1",
			durationWatched: 600,
			isFullWatch: false,
			watchedAt: new Date(Date.now() - 60_000),
			createdAt: new Date(),
			updatedAt: new Date(),
		});

		const insights = await watchedHistoryService.getInsights("7d", "profile-1");

		expect(insights.totalMinutes).toBe(10);
	});

	test("reports zero minutes for days without activity", async () => {
		const insights = await watchedHistoryService.getInsights("7d", "profile-1");

		expect(insights.dailyActivity).toHaveLength(7);
		expect(insights.dailyActivity.every((day) => day.minutes === 0)).toBe(true);
	});

	test("all-time totals include plays older than a year that one-year totals omit", async () => {
		await seedPlay("old-800d", 800, 600);
		await seedPlay("old-500d", 500, 1200);
		await seedPlay("recent-10d", 10, 900);

		const all = await watchedHistoryService.getInsights("all", "profile-1");
		const year = await watchedHistoryService.getInsights("1y", "profile-1");

		expect(all.totalMinutes).toBe(45);
		expect(year.totalMinutes).toBe(15);
	});

	test("all-time insights have no previous period to compare against", async () => {
		await seedPlay("old-800d", 800, 600);

		const insights = await watchedHistoryService.getInsights("all", "profile-1");

		expect(insights.previousPeriodMinutes).toBe(null);
		expect(insights.dailyActivity).toHaveLength(30);
	});

	test("all-time daily average divides by the profile's first play, not a fixed year", async () => {
		for (let index = 0; index < 10; index++) {
			await seedPlay(`average-${index}`, 29 - index, 3600);
		}

		const insights = await watchedHistoryService.getInsights("all", "profile-1");

		expect(insights.totalMinutes).toBe(600);
		expect(insights.dailyAverageMinutes).toBe(20);
	});

	test("a monthly range still compares against the preceding month", async () => {
		await seedPlay("previous-40d", 40, 600);
		await seedPlay("current-10d", 10, 900);

		const insights = await watchedHistoryService.getInsights("30d", "profile-1");

		expect(insights.totalMinutes).toBe(15);
		expect(insights.previousPeriodMinutes).toBe(10);
	});
});

describe("WatchedHistoryService getInsights rating ceiling", () => {
	afterEach(clearPolicyState);

	test("all-time daily average starts at the first play the profile may see", async () => {
		await insertProfilePolicies(db.client(), {
			id: "policy-kids",
			name: "Kids",
			rules: { "content.restrictRatings": true, "content.allowedRatings": UP_TO_PG, "content.includeUnrated": false },
		});
		await insertProfiles(db.client(), [{ id: "profile-kids", userId: "user-1", name: "Kids", policyId: "policy-kids" }]);
		clearPolicyState();
		watchedHistoryService.clearCache("profile-kids");

		const hiddenFile = await insertMovieMediaFile(db.client(), "/media/hidden-r.mkv", "movie-hidden-r");
		await db.client().update(schema.metadata).set({ contentRating: "R" }).where(eq(schema.metadata.id, "movie-hidden-r"));
		const allowedFile = await insertMovieMediaFile(db.client(), "/media/allowed-g.mkv", "movie-allowed-g");
		await db.client().update(schema.metadata).set({ contentRating: "G" }).where(eq(schema.metadata.id, "movie-allowed-g"));

		// The hidden play is older, but the all-time window must start at the allowed one.
		await insertWatchedHistory(db.client(), {
			id: "hidden-play",
			mediaFileId: hiddenFile,
			profileId: "profile-kids",
			durationWatched: 600,
			isFullWatch: false,
			watchedAt: new Date(Date.now() - 29 * 86_400_000),
			createdAt: new Date(),
			updatedAt: new Date(),
		});
		await insertWatchedHistory(db.client(), {
			id: "allowed-play",
			mediaFileId: allowedFile,
			profileId: "profile-kids",
			durationWatched: 600,
			isFullWatch: false,
			watchedAt: new Date(Date.now() - 3 * 86_400_000),
			createdAt: new Date(),
			updatedAt: new Date(),
		});

		const insights = await watchedHistoryService.getInsights("all", "profile-kids");

		// The window covers four calendar days (three full days plus the elapsed one): 10 / 4 rounds to 3.
		expect(insights.totalMinutes).toBe(10);
		expect(insights.dailyAverageMinutes).toBe(3);
	});
});

describe("WatchedHistoryService getWrapped", () => {
	test("lists at most five most-watched movies", async () => {
		const year = new Date().getFullYear();
		for (let index = 1; index <= 6; index++) {
			const fileId = await insertMovieMediaFile(db.client(), `/media/wrapped-${index}.mkv`, `wrapped-${index}`);
			await insertWatchedHistory(db.client(), {
				id: `wrapped-play-${index}`,
				mediaFileId: fileId,
				profileId: "profile-1",
				durationWatched: 600 + index,
				isFullWatch: true,
				watchedAt: new Date(year, 5, 15),
				createdAt: new Date(),
				updatedAt: new Date(),
			});
		}

		const wrapped = await watchedHistoryService.getWrapped(year, "profile-1");

		expect(wrapped.moviesWatchedCount).toBe(6);
		expect(wrapped.topMovies).toHaveLength(5);
	});

	test("ranks actors by minutes and keeps the earlier actor when minutes tie", async () => {
		const year = new Date().getFullYear();
		const actors = [
			{ name: "Actor A", metadataId: "actor-title-a", durationWatched: 1800 },
			{ name: "Actor B", metadataId: "actor-title-b", durationWatched: 1800 },
			{ name: "Actor C", metadataId: "actor-title-c", durationWatched: 1200 },
			{ name: "Actor D", metadataId: "actor-title-d", durationWatched: 900 },
			{ name: "Actor E", metadataId: "actor-title-e", durationWatched: 600 },
			{ name: "Actor F", metadataId: "actor-title-f", durationWatched: 600 },
		];
		for (const [index, actor] of actors.entries()) {
			const fileId = await insertMovieMediaFile(db.client(), `/media/${actor.metadataId}.mkv`, actor.metadataId);
			await insertWatchedHistory(db.client(), {
				id: `actor-play-${index}`,
				mediaFileId: fileId,
				profileId: "profile-1",
				durationWatched: actor.durationWatched,
				isFullWatch: true,
				watchedAt: new Date(year, 5, 15),
				createdAt: new Date(),
				updatedAt: new Date(),
			});
		}
		await insertPeople(
			db.client(),
			actors.map((actor, index) => ({ id: `person-${index}`, stableKey: `person-${index}`, name: actor.name })),
		);
		await insertMetadataCast(
			db.client(),
			actors.map((actor, index) => ({ metadataId: actor.metadataId, personId: `person-${index}`, role: "Actor" })),
		);

		const wrapped = await watchedHistoryService.getWrapped(year, "profile-1");

		expect(wrapped.topActors).toEqual([
			{ name: "Actor A", minutes: 30 },
			{ name: "Actor B", minutes: 30 },
			{ name: "Actor C", minutes: 20 },
			{ name: "Actor D", minutes: 15 },
			{ name: "Actor E", minutes: 10 },
		]);

		const insights = await watchedHistoryService.getInsights("all", "profile-1");

		expect(insights.topActor).toEqual({ name: "Actor A", minutes: 30 });
	});
});

describe("WatchedHistoryService sync", () => {
	test("an unknown media file is a 404, not an FK violation", async () => {
		await expect(watchedHistoryService.sync({ mediaFileId: "file-missing" }, "profile-1")).rejects.toMatchObject({
			code: "entity.not_found",
			params: { entityType: "MediaFile", entityId: "file-missing" },
		});
	});

	test("marking a file watched advances Continue Watching", async () => {
		const fileId = await seedMovieFile();

		await watchedHistoryService.sync({ mediaFileId: fileId, isFullWatch: true }, "profile-1");

		const progress = (await selectPlaybackProgress(db.client())).filter((row) => row.mediaFileId === fileId);
		expect(progress).toMatchObject([{ profileId: "profile-1", position: 600, duration: 600, completed: true }]);
	});

	test("a partial watch records history but leaves playback progress untouched", async () => {
		const fileId = await seedMovieFile();

		await watchedHistoryService.sync({ mediaFileId: fileId }, "profile-1");

		expect(await selectPlaybackProgress(db.client())).toEqual([]);
		expect(await selectWatchedHistory(db.client())).toMatchObject([{ profileId: "profile-1", mediaFileId: fileId, isFullWatch: false }]);
	});

	test("marking an already finished file again adds no history row", async () => {
		const fileId = await seedMovieFile();

		await watchedHistoryService.sync({ mediaFileId: fileId, isFullWatch: true }, "profile-1");
		await watchedHistoryService.sync({ mediaFileId: fileId, isFullWatch: true }, "profile-1");

		expect(await selectWatchedHistory(db.client())).toHaveLength(1);
	});
});

describe("WatchedHistoryService sync rating ceiling", () => {
	let allowedFile = "";
	let blockedFile = "";

	async function seedRatedFile(path: string, metadataId: string, rating: string): Promise<string> {
		const fileId = await insertMovieMediaFile(db.client(), path, metadataId);
		await db.client().update(schema.metadata).set({ contentRating: rating }).where(eq(schema.metadata.id, metadataId));
		await updateMediaFileDuration(db.client(), fileId, 600);

		return fileId;
	}

	beforeEach(async () => {
		await insertProfilePolicies(db.client(), {
			id: "policy-kids",
			name: "Kids",
			rules: { "content.restrictRatings": true, "content.allowedRatings": UP_TO_PG, "content.includeUnrated": false },
		});
		await insertProfiles(db.client(), [
			{ id: "profile-kids", userId: "user-1", name: "Kids", policyId: "policy-kids" },
			{ id: "profile-adult", userId: "user-1", name: "Adult" },
		]);
		allowedFile = await seedRatedFile("/media/rated-g.mkv", "movie-g", "G");
		blockedFile = await seedRatedFile("/media/rated-r.mkv", "movie-r", "R");
	});

	afterEach(clearPolicyState);

	test("refuses to record a play of a title above the ceiling", async () => {
		await expect(watchedHistoryService.sync({ mediaFileId: blockedFile }, "profile-kids")).rejects.toMatchObject({
			category: "not_found",
			code: "entity.not_found",
			params: { entityType: "Metadata", entityId: "movie-r" },
		});
		expect(await selectWatchedHistory(db.client())).toEqual([]);
	});

	test("refuses to mark a title above the ceiling watched", async () => {
		await expect(watchedHistoryService.sync({ mediaFileId: blockedFile, isFullWatch: true }, "profile-kids")).rejects.toMatchObject({
			category: "not_found",
			code: "entity.not_found",
			params: { entityType: "Metadata", entityId: "movie-r" },
		});
		expect(await selectPlaybackProgress(db.client())).toEqual([]);
		expect(await selectWatchedHistory(db.client())).toEqual([]);
	});

	test("records a play of an allowed title for a restricted profile", async () => {
		await watchedHistoryService.sync({ mediaFileId: allowedFile }, "profile-kids");

		expect(await selectWatchedHistory(db.client())).toMatchObject([
			{ profileId: "profile-kids", mediaFileId: allowedFile, isFullWatch: false },
		]);
	});

	test("records a title above the kids ceiling for an unrestricted profile", async () => {
		await watchedHistoryService.sync({ mediaFileId: blockedFile, isFullWatch: true }, "profile-adult");

		expect(await selectPlaybackProgress(db.client())).toMatchObject([
			{ profileId: "profile-adult", mediaFileId: blockedFile, position: 600, duration: 600, completed: true },
		]);
	});
});
