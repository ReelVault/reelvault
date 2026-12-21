import { beforeEach, describe, expect, test } from "bun:test";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { profilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";

import { insertEpisodes, insertProfiles, insertSeasons, insertUsers } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { SubtitleDelayService } from "./subtitle-delay.service";

const db = useTestDatabase({ queryStats: true });

const service = new SubtitleDelayService(profilePreferencesRepository);

beforeEach(async () => {
	const client = databaseFactory.getClient();
	await insertUsers(client, { id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true });
	await insertProfiles(client, [
		{ id: "p-1", userId: "user-1", name: "Ann" },
		{ id: "p-2", userId: "user-1", name: "Other" },
	]);
	await client.insert(schema.libraries).values({ id: "lib-1", name: "Movies", type: "movies" });
	await client.insert(schema.metadata).values([
		{ id: "series-1", stableKey: "series-1", title: "Series", type: "tv_show", releaseDate: "2026-01-01" },
		{ id: "series-2", stableKey: "series-2", title: "Other series", type: "tv_show", releaseDate: "2026-01-01" },
	]);
	await insertSeasons(client, [
		{ id: "season-1", stableKey: "season-1", metadataId: "series-1", seasonNumber: 1 },
		{ id: "season-2", stableKey: "season-2", metadataId: "series-2", seasonNumber: 1 },
	]);
	await insertEpisodes(client, [
		{ id: "episode-1", seasonId: "season-1", stableKey: "episode-1", episodeNumber: 1 },
		{ id: "episode-2", seasonId: "season-1", stableKey: "episode-2", episodeNumber: 2 },
		{ id: "episode-3", seasonId: "season-2", stableKey: "episode-3", episodeNumber: 1 },
	]);
	await client.insert(schema.mediaFiles).values([
		{ id: "file-1", libraryId: "lib-1", metadataId: "series-1", episodeId: "episode-1", filePath: "/a.mkv", fileName: "a.mkv" },
		{ id: "file-2", libraryId: "lib-1", metadataId: "series-1", episodeId: "episode-2", filePath: "/b.mkv", fileName: "b.mkv" },
		{ id: "file-3", libraryId: "lib-1", metadataId: "series-2", episodeId: "episode-3", filePath: "/c.mkv", fileName: "c.mkv" },
	]);
});

describe("subtitle delay precedence", () => {
	test("a file's own delay wins over its series value", async () => {
		await service.setSeries("series-1", -2_000, "p-1");
		await service.setForFile("file-1", 3_000, "p-1");

		expect(await service.getForFile("file-1", "p-1")).toEqual({ mediaFileId: "file-1", subtitleDelayMs: 3_000 });
	});

	test("files without their own delay inherit the series value", async () => {
		await service.setSeries("series-1", -1_500, "p-1");

		expect(await service.getForFile("file-1", "p-1")).toEqual({ mediaFileId: "file-1", subtitleDelayMs: -1_500 });
		expect(await service.getForFile("file-2", "p-1")).toEqual({ mediaFileId: "file-2", subtitleDelayMs: -1_500 });
		expect(await service.getForFile("file-3", "p-1")).toEqual({ mediaFileId: "file-3", subtitleDelayMs: 0 });
	});

	test("a caller-supplied title id resolves the series fallback without re-reading the file identity", async () => {
		await service.setSeries("series-1", -1_500, "p-1");
		profilePreferencesRepository.invalidateAll();
		db.resetStatements();

		// One read: the profile's delay overrides. The identity read the lookup
		// would do on its own is skipped because the caller already knows the title.
		expect(await service.getForFile("file-1", "p-1", "series-1")).toEqual({ mediaFileId: "file-1", subtitleDelayMs: -1_500 });
		expect(db.statements()).toBe(1);
	});

	test("resetting a file returns it to the series fallback", async () => {
		await service.setSeries("series-1", -1_000, "p-1");
		await service.setForFile("file-1", 4_000, "p-1");

		expect(await service.resetForFile("file-1", "p-1")).toEqual({ mediaFileId: "file-1", subtitleDelayMs: -1_000 });
		expect(await service.getForFile("file-1", "p-1")).toEqual({ mediaFileId: "file-1", subtitleDelayMs: -1_000 });
	});

	test("resetting a series removes the fallback for every file", async () => {
		await service.setSeries("series-1", -1_000, "p-1");

		expect(await service.resetSeries("series-1", "p-1")).toEqual({ metadataId: "series-1", subtitleDelayMs: 0 });
		expect(await service.getSeries("series-1", "p-1")).toEqual({ metadataId: "series-1", subtitleDelayMs: 0 });
		expect(await service.getForFile("file-2", "p-1")).toEqual({ mediaFileId: "file-2", subtitleDelayMs: 0 });
	});

	test("another profile keeps its own delays", async () => {
		await service.setSeries("series-1", -2_000, "p-1");
		await service.setForFile("file-1", 3_000, "p-1");

		expect(await service.getForFile("file-1", "p-2")).toEqual({ mediaFileId: "file-1", subtitleDelayMs: 0 });
		expect(await service.getSeries("series-1", "p-2")).toEqual({ metadataId: "series-1", subtitleDelayMs: 0 });
	});

	test("accepts both bounds and refuses a shift beyond them", async () => {
		expect(await service.setForFile("file-1", -10_000, "p-1")).toEqual({ mediaFileId: "file-1", subtitleDelayMs: -10_000 });
		expect(await service.setSeries("series-1", 10_000, "p-1")).toEqual({ metadataId: "series-1", subtitleDelayMs: 10_000 });

		const fileFailure = await service.setForFile("file-1", 10_001, "p-1").catch((error: unknown) => error);
		const seriesFailure = await service.setSeries("series-1", -10_001, "p-1").catch((error: unknown) => error);
		expect(fileFailure).toMatchObject({ category: "validation", code: "playback.subtitle_delay_out_of_range" });
		expect(seriesFailure).toMatchObject({ category: "validation", code: "playback.subtitle_delay_out_of_range" });
	});
});
