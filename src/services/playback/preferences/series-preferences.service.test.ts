import { beforeEach, describe, expect, test } from "bun:test";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { profilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";

import { insertEpisodes, insertMetadata, insertProfiles, insertSeasons, insertUsers } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { SeriesPreferencesService } from "./series-preferences.service";

useTestDatabase();

beforeEach(async () => {
	const client = databaseFactory.getClient();
	await insertUsers(client, { id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true });
	await insertProfiles(client, [
		{ id: "p-1", userId: "user-1", name: "Ann" },
		{ id: "p-2", userId: "user-1", name: "Other profile" },
	]);
	await insertMetadata(client, [
		{
			id: "meta-series",
			stableKey: "series:1",
			title: "Series",
			type: "tv_show",
			releaseDate: "2026-01-01",
		},
		{
			id: "meta-other",
			stableKey: "series:2",
			title: "Other series",
			type: "tv_show",
			releaseDate: "2026-01-01",
		},
	]);
	await insertSeasons(client, [
		{ id: "season-0", metadataId: "meta-series", stableKey: "season:0", seasonNumber: 0 },
		{ id: "season-1", metadataId: "meta-series", stableKey: "season:1", seasonNumber: 1 },
		{ id: "season-2", metadataId: "meta-series", stableKey: "season:2", seasonNumber: 2 },
		{ id: "season-other", metadataId: "meta-other", stableKey: "season:other", seasonNumber: 1 },
	]);
	await insertEpisodes(client, [
		{
			id: "ep-special",
			seasonId: "season-0",
			stableKey: "episode:special",
			episodeType: "special",
			episodeNumber: 1,
		},
		{ id: "ep-1", seasonId: "season-1", stableKey: "episode:1", episodeNumber: 1, absoluteNumber: 2 },
		{ id: "ep-2", seasonId: "season-1", stableKey: "episode:2", episodeNumber: 2, absoluteNumber: 1 },
		{ id: "ep-3", seasonId: "season-2", stableKey: "episode:3", episodeNumber: 1, absoluteNumber: 3 },
		{ id: "ep-other", seasonId: "season-other", stableKey: "episode:other", episodeNumber: 1 },
	]);
});

describe("series preferences service", () => {
	test("returns the default policy and the title's special count", async () => {
		const service = new SeriesPreferencesService(profilePreferencesRepository);

		expect(await service.getSpecialsSettings("meta-series", "p-1")).toEqual({
			metadataId: "meta-series",
			specialsPolicy: "separate",
			specialsCount: 1,
		});
	});

	test("returns the stored policy as a stable action result", async () => {
		const service = new SeriesPreferencesService(profilePreferencesRepository);

		expect(await service.setSpecialsPolicy("meta-series", "seasonZero", "p-1")).toEqual({
			metadataId: "meta-series",
			specialsPolicy: "seasonZero",
			specialsCount: 1,
		});
		expect(await service.getSpecialsSettings("meta-series", "p-1")).toMatchObject({ specialsPolicy: "seasonZero" });
	});
});

describe("series episode order settings", () => {
	const service = new SeriesPreferencesService(profilePreferencesRepository);

	test("keeps season/episode order by default", async () => {
		expect(await service.getOrderSettings("meta-series", "p-1")).toEqual({
			metadataId: "meta-series",
			mode: "airing",
			episodeIds: ["ep-special", "ep-1", "ep-2", "ep-3"],
			manualEpisodeIds: [],
		});
	});

	test("returns the DVD order from the stored season and episode numbers", async () => {
		const result = await service.setEpisodeOrder("meta-series", { mode: "dvd", episodeIds: [] }, "p-1");

		expect(result).toEqual({
			metadataId: "meta-series",
			mode: "dvd",
			episodeIds: ["ep-special", "ep-1", "ep-2", "ep-3"],
			manualEpisodeIds: [],
		});
	});

	test("orders an absolute-numbered anime by absolute number", async () => {
		const result = await service.setEpisodeOrder("meta-series", { mode: "absolute", episodeIds: [] }, "p-1");

		expect(result.episodeIds).toEqual(["ep-2", "ep-1", "ep-3", "ep-special"]);
	});

	test("returns the effective order of a manual list with the remaining episodes appended", async () => {
		const result = await service.setEpisodeOrder("meta-series", { mode: "manual", episodeIds: ["ep-3", "ep-1"] }, "p-1");

		expect(result).toEqual({
			metadataId: "meta-series",
			mode: "manual",
			episodeIds: ["ep-3", "ep-1", "ep-special", "ep-2"],
			manualEpisodeIds: ["ep-3", "ep-1"],
		});
		expect(await service.getOrderSettings("meta-series", "p-1")).toMatchObject({
			mode: "manual",
			episodeIds: ["ep-3", "ep-1", "ep-special", "ep-2"],
		});
	});

	test("resets to the default when airing is saved", async () => {
		await service.setEpisodeOrder("meta-series", { mode: "manual", episodeIds: ["ep-3", "ep-1"] }, "p-1");
		const result = await service.setEpisodeOrder("meta-series", { mode: "airing", episodeIds: [] }, "p-1");

		expect(result).toEqual({
			metadataId: "meta-series",
			mode: "airing",
			episodeIds: ["ep-special", "ep-1", "ep-2", "ep-3"],
			manualEpisodeIds: [],
		});
	});

	test("keeps one profile's order out of another profile", async () => {
		await service.setEpisodeOrder("meta-series", { mode: "manual", episodeIds: ["ep-3", "ep-1"] }, "p-1");

		expect(await service.getOrderSettings("meta-series", "p-2")).toEqual({
			metadataId: "meta-series",
			mode: "airing",
			episodeIds: ["ep-special", "ep-1", "ep-2", "ep-3"],
			manualEpisodeIds: [],
		});
	});

	test("refuses an episode id that is not part of the series", async () => {
		const failure = await service
			.setEpisodeOrder("meta-series", { mode: "manual", episodeIds: ["ep-1", "ep-missing"] }, "p-1")
			.catch((error: unknown) => error);

		expect(failure).toMatchObject({ category: "validation", code: "series.episode_order_episode_not_in_series" });
	});

	test("refuses an episode id from another series", async () => {
		const failure = await service
			.setEpisodeOrder("meta-series", { mode: "manual", episodeIds: ["ep-1", "ep-other"] }, "p-1")
			.catch((error: unknown) => error);

		expect(failure).toMatchObject({ category: "validation", code: "series.episode_order_episode_not_in_series" });
	});

	test("refuses a duplicated episode id", async () => {
		const failure = await service
			.setEpisodeOrder("meta-series", { mode: "manual", episodeIds: ["ep-1", "ep-1"] }, "p-1")
			.catch((error: unknown) => error);

		expect(failure).toMatchObject({ category: "validation", code: "series.episode_order_duplicate_episode" });
	});
});
