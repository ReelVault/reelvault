import { beforeEach, describe, expect, test } from "bun:test";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { playbackRepository } from "@/repositories/playback/playback.repository";
import { profilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";
import { SeriesPreferencesService } from "@/services/playback/preferences/series-preferences.service";
import {
	insertEpisodes,
	insertLibraries,
	insertMediaFiles,
	insertMetadata,
	insertPlaybackProgress,
	insertProfiles,
	insertSeasons,
	insertUsers,
} from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { EpisodeQueueService } from "./episode-queue.service";
import { NextUpRulesService } from "./next-up-rules.service";

useTestDatabase();

const now = new Date("2026-11-29T12:00:00.000Z");
const day = 24 * 60 * 60 * 1000;

beforeEach(async () => {
	const client = databaseFactory.getClient();
	await insertUsers(client, [{ id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true }]);
	await insertProfiles(client, [
		{ id: "p-1", userId: "user-1", name: "Ann" },
		{ id: "p-2", userId: "user-1", name: "Other" },
	]);
	await insertLibraries(client, { id: "lib-1", name: "TV", type: "tv_shows" });
	await insertMetadata(client, { id: "show-1", stableKey: "show-1", title: "Show", type: "tv_show", releaseDate: "2026-01-01" });
	await insertSeasons(client, [
		{ id: "s-0", stableKey: "season-0", metadataId: "show-1", seasonNumber: 0 },
		{ id: "s-1", stableKey: "season-1", metadataId: "show-1", seasonNumber: 1 },
		{ id: "s-2", stableKey: "season-2", metadataId: "show-1", seasonNumber: 2 },
	]);
	await insertEpisodes(client, [
		{ id: "e-special", stableKey: "special", seasonId: "s-0", episodeNumber: 1, episodeType: "special", title: "Holiday" },
		{ id: "e-1", stableKey: "e1", seasonId: "s-1", episodeNumber: 1, title: "Pilot" },
		{ id: "e-2", stableKey: "e2", seasonId: "s-1", episodeNumber: 2, title: "Second" },
		{ id: "e-3", stableKey: "e3", seasonId: "s-1", episodeNumber: 3, title: "Third" },
		{ id: "e-4", stableKey: "e4", seasonId: "s-2", episodeNumber: 1, title: "Fourth" },
		{ id: "e-5", stableKey: "e5", seasonId: "s-2", episodeNumber: 2, title: "Fifth" },
	]);
	await insertMediaFiles(client, [
		{ id: "mf-special", libraryId: "lib-1", metadataId: "show-1", episodeId: "e-special", filePath: "/tv/s0e1.mkv", fileName: "s0e1.mkv" },
		{ id: "mf-1", libraryId: "lib-1", metadataId: "show-1", episodeId: "e-1", filePath: "/tv/s1e1.mkv", fileName: "s1e1.mkv" },
		{ id: "mf-2", libraryId: "lib-1", metadataId: "show-1", episodeId: "e-2", filePath: "/tv/s1e2.mkv", fileName: "s1e2.mkv" },
		{ id: "mf-3", libraryId: "lib-1", metadataId: "show-1", episodeId: "e-3", filePath: "/tv/s1e3.mkv", fileName: "s1e3.mkv" },
		{ id: "mf-4", libraryId: "lib-1", metadataId: "show-1", episodeId: "e-4", filePath: "/tv/s2e1.mkv", fileName: "s2e1.mkv" },
		{ id: "mf-5", libraryId: "lib-1", metadataId: "show-1", episodeId: "e-5", filePath: "/tv/s2e2.mkv", fileName: "s2e2.mkv" },
	]);
	await profilePreferencesRepository.reset({ profileId: "p-1" });
	await profilePreferencesRepository.reset({ profileId: "p-2" });
});

function createService(): EpisodeQueueService {
	return new EpisodeQueueService({ repository: playbackRepository, preferences: profilePreferencesRepository });
}

describe("up-next queue", () => {
	test("lists five episodes in effective order from the first unwatched one", async () => {
		const service = createService();

		const entries = await service.getUpNext("show-1", "p-1", 5, now);

		expect(entries.map((entry) => entry.episodeId)).toEqual(["e-1", "e-2", "e-3", "e-4", "e-5"]);
		expect(entries.map((entry) => entry.reason)).toEqual(["unwatched", "next_episode", "next_episode", "next_episode", "next_episode"]);
		expect(entries[0]).toMatchObject({ mediaFileId: "mf-1", title: "Pilot", seasonNumber: 1, episodeNumber: 1, available: true });
	});

	test("caps the list at three episodes", async () => {
		const service = createService();

		expect((await service.getUpNext("show-1", "p-1", 3, now)).map((entry) => entry.episodeId)).toEqual(["e-1", "e-2", "e-3"]);
	});

	test("returns only the remaining episodes at the end of the series", async () => {
		const client = databaseFactory.getClient();
		await insertPlaybackProgress(client, [
			{
				profileId: "p-1",
				mediaFileId: "mf-1",
				position: 500,
				duration: 500,
				completed: true,
				updatedAt: new Date(now.getTime() - 4 * 1000),
			},
			{
				profileId: "p-1",
				mediaFileId: "mf-2",
				position: 500,
				duration: 500,
				completed: true,
				updatedAt: new Date(now.getTime() - 3 * 1000),
			},
			{
				profileId: "p-1",
				mediaFileId: "mf-3",
				position: 500,
				duration: 500,
				completed: true,
				updatedAt: new Date(now.getTime() - 2 * 1000),
			},
			{ profileId: "p-1", mediaFileId: "mf-4", position: 500, duration: 500, completed: true, updatedAt: now },
		]);
		const service = createService();

		const entries = await service.getUpNext("show-1", "p-1", 5, now);

		expect(entries.map((entry) => entry.episodeId)).toEqual(["e-5"]);
		expect(entries[0]?.reason).toBe("next_episode");
	});

	test("resumes the most recently watched episode at its saved position", async () => {
		const client = databaseFactory.getClient();
		await insertPlaybackProgress(client, {
			profileId: "p-1",
			mediaFileId: "mf-2",
			position: 120,
			duration: 600,
			completed: false,
			updatedAt: now,
		});
		const service = createService();

		const entries = await service.getUpNext("show-1", "p-1", 3, now);

		expect(entries.map((entry) => entry.episodeId)).toEqual(["e-2", "e-3", "e-4"]);
		expect(entries[0]?.reason).toBe("resume");
		expect(entries[0]?.resumePositionSeconds).toBe(120);
	});

	test("leaves out specials that the profile keeps separate", async () => {
		const service = createService();

		expect((await service.getUpNext("show-1", "p-1", 5, now)).map((entry) => entry.episodeId)).not.toContain("e-special");
	});

	test("includes specials in season zero when the profile chooses that policy", async () => {
		await new SeriesPreferencesService(profilePreferencesRepository).setSpecialsPolicy("show-1", "seasonZero", "p-1");
		const service = createService();

		expect((await service.getUpNext("show-1", "p-1", 5, now)).map((entry) => entry.episodeId)).toEqual([
			"e-special",
			"e-1",
			"e-2",
			"e-3",
			"e-4",
		]);
	});

	test("follows the profile's manual episode order", async () => {
		await new SeriesPreferencesService(profilePreferencesRepository).setEpisodeOrder(
			"show-1",
			{ mode: "manual", episodeIds: ["e-4", "e-2"] },
			"p-1",
		);
		const service = createService();

		expect((await service.getUpNext("show-1", "p-1", 5, now)).map((entry) => entry.episodeId)).toEqual(["e-4", "e-2", "e-1", "e-3", "e-5"]);
	});
});

describe("up-next rules and profile isolation", () => {
	test("offers no up-next for a rejected series", async () => {
		await new NextUpRulesService(profilePreferencesRepository).rejectSeries("show-1", "p-1");
		const service = createService();

		expect(await service.getUpNext("show-1", "p-1", 5, now)).toEqual([]);
	});

	test("ignores progress older than the profile's days limit", async () => {
		const client = databaseFactory.getClient();
		await insertPlaybackProgress(client, {
			profileId: "p-1",
			mediaFileId: "mf-1",
			position: 500,
			duration: 500,
			completed: true,
			updatedAt: new Date(now.getTime() - 30 * day),
		});
		await new NextUpRulesService(profilePreferencesRepository).setMaxAgeDays(7, "p-1");
		const service = createService();

		const entries = await service.getUpNext("show-1", "p-1", 3, now);

		expect(entries.map((entry) => entry.episodeId)).toEqual(["e-1", "e-2", "e-3"]);
		expect(entries[0]?.reason).toBe("unwatched");
	});

	test("keeps another profile's watched episodes out of this profile's queue", async () => {
		const client = databaseFactory.getClient();
		await insertPlaybackProgress(client, [
			{ profileId: "p-1", mediaFileId: "mf-1", position: 500, duration: 500, completed: true, updatedAt: new Date(now.getTime() - 1000) },
			{ profileId: "p-1", mediaFileId: "mf-2", position: 500, duration: 500, completed: true, updatedAt: now },
			{ profileId: "p-2", mediaFileId: "mf-4", position: 120, duration: 500, completed: false, updatedAt: now },
		]);
		const service = createService();

		expect((await service.getUpNext("show-1", "p-1", 3, now)).map((entry) => entry.episodeId)).toEqual(["e-3", "e-4", "e-5"]);
		expect((await service.getUpNext("show-1", "p-2", 3, now)).map((entry) => entry.episodeId)).toEqual(["e-4", "e-5"]);
	});
});

describe("session queue position", () => {
	test("reports the one-based position and total from the effective order", async () => {
		const service = createService();

		expect(await service.getSessionQueue("show-1", "e-4", "p-1")).toEqual({ position: 4, total: 5 });
		expect(await service.getSessionQueue("show-1", "e-special", "p-1")).toEqual({ position: 1, total: 1 });
	});

	test("uses the manual order for the position", async () => {
		await new SeriesPreferencesService(profilePreferencesRepository).setEpisodeOrder(
			"show-1",
			{ mode: "manual", episodeIds: ["e-5", "e-2"] },
			"p-1",
		);
		const service = createService();

		expect(await service.getSessionQueue("show-1", "e-5", "p-1")).toEqual({ position: 1, total: 5 });
		expect(await service.getSessionQueue("show-1", "e-1", "p-1")).toEqual({ position: 3, total: 5 });
	});
});

describe("episode neighbors", () => {
	test("brackets a middle episode with the previous and next entries", async () => {
		const service = createService();

		const neighbors = await service.getNeighbors("show-1", "e-3", "p-1");

		expect(neighbors.previous?.episodeId).toBe("e-2");
		expect(neighbors.next?.episodeId).toBe("e-4");
		expect(neighbors.previous).toMatchObject({ mediaFileId: "mf-2", title: "Second", seasonNumber: 1, episodeNumber: 2, available: true });
	});

	test("has no previous episode at the start of the series", async () => {
		const service = createService();

		expect(await service.getNeighbors("show-1", "e-1", "p-1")).toMatchObject({
			previous: null,
			next: { episodeId: "e-2" },
		});
	});

	test("has no next episode at the end of the series", async () => {
		const service = createService();

		expect(await service.getNeighbors("show-1", "e-5", "p-1")).toMatchObject({
			previous: { episodeId: "e-4" },
			next: null,
		});
	});

	test("crosses from the last episode of one season to the first of the next", async () => {
		const service = createService();

		const neighbors = await service.getNeighbors("show-1", "e-3", "p-1");

		expect(neighbors.next).toMatchObject({ episodeId: "e-4", seasonNumber: 2, episodeNumber: 1 });
	});

	test("skips a special kept separate from the numbered seasons", async () => {
		const service = createService();

		expect(await service.getNeighbors("show-1", "e-1", "p-1")).toMatchObject({ previous: null, next: { episodeId: "e-2" } });
	});

	test("includes a season-zero special immediately before the first episode", async () => {
		await new SeriesPreferencesService(profilePreferencesRepository).setSpecialsPolicy("show-1", "seasonZero", "p-1");
		const service = createService();

		expect(await service.getNeighbors("show-1", "e-1", "p-1")).toMatchObject({
			previous: { episodeId: "e-special", seasonNumber: 0 },
			next: { episodeId: "e-2" },
		});
	});

	test("exposes a neighbor's saved resume position", async () => {
		await insertPlaybackProgress(databaseFactory.getClient(), {
			profileId: "p-1",
			mediaFileId: "mf-2",
			position: 90,
			duration: 500,
			completed: false,
			updatedAt: now,
		});
		const service = createService();

		expect((await service.getNeighbors("show-1", "e-3", "p-1")).previous?.resumePositionSeconds).toBe(90);
	});

	test("refuses an episode that belongs to another series", async () => {
		const client = databaseFactory.getClient();
		await insertMetadata(client, { id: "show-2", stableKey: "show-2", title: "Other", type: "tv_show", releaseDate: "2026-01-01" });
		await insertSeasons(client, { id: "s-other", stableKey: "s-other", metadataId: "show-2", seasonNumber: 1 });
		await insertEpisodes(client, { id: "e-other", stableKey: "e-other", seasonId: "s-other", episodeNumber: 1 });
		const service = createService();

		const failure = await service.getNeighbors("show-1", "e-other", "p-1").catch((error: unknown) => error);

		expect(failure).toMatchObject({ category: "not_found", code: "entity.not_found" });
	});
});

describe("series progress counts", () => {
	test("counts watched episodes in the effective order and reports the percentage", async () => {
		const client = databaseFactory.getClient();
		await insertPlaybackProgress(client, [
			{ profileId: "p-1", mediaFileId: "mf-1", position: 500, duration: 500, completed: true, updatedAt: new Date(now.getTime() - 1000) },
			{ profileId: "p-1", mediaFileId: "mf-2", position: 500, duration: 500, completed: true, updatedAt: now },
		]);
		const service = createService();

		const progress = await service.getProgress("show-1", "p-1");

		expect(progress.watched).toBe(2);
		expect(progress.total).toBe(5);
		expect(progress.percent).toBe(40);
		expect(progress.nextEpisode).toMatchObject({ episodeId: "e-3", seasonNumber: 1, episodeNumber: 3, mediaFileId: "mf-3" });
		expect(progress.lastWatchedEpisode).toMatchObject({ episodeId: "e-2", resumePositionSeconds: null });
	});

	test("keeps another profile's watched episodes out of the totals", async () => {
		const client = databaseFactory.getClient();
		await insertPlaybackProgress(client, [
			{ profileId: "p-1", mediaFileId: "mf-1", position: 500, duration: 500, completed: true, updatedAt: now },
			{ profileId: "p-2", mediaFileId: "mf-4", position: 120, duration: 500, completed: false, updatedAt: now },
		]);
		const service = createService();

		expect(await service.getProgress("show-1", "p-1")).toMatchObject({ watched: 1, total: 5, percent: 20 });
		expect(await service.getProgress("show-1", "p-2")).toMatchObject({
			watched: 0,
			total: 5,
			percent: 0,
			nextEpisode: { episodeId: "e-1" },
			lastWatchedEpisode: { episodeId: "e-4", resumePositionSeconds: 120 },
		});
	});

	test("excludes a special kept separate from the numbered seasons", async () => {
		await insertPlaybackProgress(databaseFactory.getClient(), {
			profileId: "p-1",
			mediaFileId: "mf-special",
			position: 500,
			duration: 500,
			completed: true,
			updatedAt: now,
		});
		const service = createService();

		expect(await service.getProgress("show-1", "p-1")).toMatchObject({ watched: 0, total: 5, percent: 0 });
	});

	test("counts a season-zero special when the profile includes it", async () => {
		await new SeriesPreferencesService(profilePreferencesRepository).setSpecialsPolicy("show-1", "seasonZero", "p-1");
		await insertPlaybackProgress(databaseFactory.getClient(), {
			profileId: "p-1",
			mediaFileId: "mf-special",
			position: 500,
			duration: 500,
			completed: true,
			updatedAt: now,
		});
		const service = createService();

		expect(await service.getProgress("show-1", "p-1")).toMatchObject({ watched: 1, total: 6, percent: 17 });
	});
});

describe("series progress boundaries", () => {
	test("reports a completed series without a next episode", async () => {
		const client = databaseFactory.getClient();
		const files = ["mf-1", "mf-2", "mf-3", "mf-4", "mf-5"];
		await insertPlaybackProgress(
			client,
			files.map((mediaFileId, index) => ({
				profileId: "p-1",
				mediaFileId,
				position: 500,
				duration: 500,
				completed: true,
				updatedAt: new Date(now.getTime() - (5 - index) * 1000),
			})),
		);
		const service = createService();

		expect(await service.getProgress("show-1", "p-1")).toMatchObject({
			watched: 5,
			total: 5,
			percent: 100,
			nextEpisode: null,
			lastWatchedEpisode: { episodeId: "e-5" },
		});
	});

	test("reports zero progress for a series without episodes", async () => {
		await insertMetadata(databaseFactory.getClient(), {
			id: "show-empty",
			stableKey: "show-empty",
			title: "Empty",
			type: "tv_show",
			releaseDate: "2026-01-01",
		});
		const service = createService();

		expect(await service.getProgress("show-empty", "p-1")).toEqual({
			metadataId: "show-empty",
			watched: 0,
			total: 0,
			percent: 0,
			nextEpisode: null,
			lastWatchedEpisode: null,
		});
	});
});
