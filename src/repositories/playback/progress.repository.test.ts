import { expect, test } from "bun:test";

import { schema } from "@/integrations/drizzle-orm/database.schema";

import { seedTitle } from "../../../tests/helpers/media.fixture";
import {
	insertEpisodes,
	insertLibraries,
	insertMediaFiles,
	insertMetadata,
	insertPlaybackProgress,
	insertProfiles,
	insertSeasons,
	insertUsers,
} from "../../../tests/helpers/rows.fixture";
import { countStatements } from "../../../tests/helpers/statement-count.helper";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { findEpisodeProgressData, findSeasonsProgressData, findViewerProfilesByMetadataId } from "./progress.repository";

const db = useTestDatabase();

test("a profile with progress on two files of one title is a single viewer", async () => {
	const client = db.client();
	await seedTitle(client);
	await client
		.insert(schema.mediaFiles)
		.values({ id: "mf-2", libraryId: "lib-1", metadataId: "meta-1", movieId: "movie-1", fileName: "heat-2.mkv", filePath: "/heat-2.mkv" });
	await insertPlaybackProgress(client, [
		{ id: "pg-1", profileId: "profile-1", mediaFileId: "mf-1", position: 10, duration: 100, completed: false },
		{ id: "pg-2", profileId: "profile-1", mediaFileId: "mf-2", position: 20, duration: 100, completed: false },
	]);

	expect(await findViewerProfilesByMetadataId("meta-1")).toEqual([{ profileId: "profile-1", userId: "user-1" }]);
});

test("season progress seeks each episode's files by media_files_episode_idx", async () => {
	const client = db.client();
	await insertUsers(client, { id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true });
	await insertProfiles(client, { id: "profile-1", userId: "user-1", name: "Ann" });
	await insertLibraries(client, { id: "lib-tv", name: "TV", type: "tv_shows" });
	await insertMetadata(client, {
		id: "show-1",
		stableKey: "show-1",
		title: "Show",
		type: "tv_show",
		releaseDate: "2026-01-01",
		latestMediaCreatedAt: new Date(),
	});
	await insertSeasons(client, { id: "season-1", stableKey: "season-1", metadataId: "show-1", seasonNumber: 1 });
	await insertEpisodes(client, [
		{ id: "ep-1", stableKey: "ep-1", seasonId: "season-1", episodeNumber: 1, title: "Pilot" },
		{ id: "ep-2", stableKey: "ep-2", seasonId: "season-1", episodeNumber: 2, title: "Second" },
		// No media file of this title: its row keeps a null file and null progress.
		{ id: "ep-3", stableKey: "ep-3", seasonId: "season-1", episodeNumber: 3, title: "Third" },
	]);
	await insertMediaFiles(client, [
		{
			id: "mf-1",
			libraryId: "lib-tv",
			metadataId: "show-1",
			episodeId: "ep-1",
			filePath: "/tv/e1.mkv",
			fileName: "e1.mkv",
			createdAt: new Date("2026-01-01T00:00:00.000Z"),
		},
		{
			id: "mf-2",
			libraryId: "lib-tv",
			metadataId: "show-1",
			episodeId: "ep-2",
			filePath: "/tv/e2.mkv",
			fileName: "e2.mkv",
			createdAt: new Date("2026-01-02T00:00:00.000Z"),
		},
	]);
	await insertPlaybackProgress(client, [
		{ id: "pg-1", profileId: "profile-1", mediaFileId: "mf-1", position: 42, duration: 100, completed: false },
	]);

	const { result, statements } = await countStatements(db.sqlite(), () => findSeasonsProgressData(["season-1"], "profile-1"));

	// ORDER BY media_files.created_at ASC puts the file-less episode (null created_at) first.
	expect(result.map((row) => [row.episodeId, row.mediaFileId, row.position, row.duration, row.completed])).toEqual([
		["ep-3", null, null, null, null],
		["ep-1", "mf-1", 42, 100, false],
		["ep-2", "mf-2", null, null, null],
	]);
	expect(result.find((row) => row.episodeId === "ep-3")?.updatedAt).toBeNull();
	expect(statements).toHaveLength(1);
	expect(statements[0]).toContain('INDEXED BY "media_files_episode_idx"');
});

test("episode progress seeks the episode's files by media_files_episode_idx", async () => {
	const client = db.client();
	await insertUsers(client, { id: "user-1", name: "Ann", email: "ann@example.com", emailVerified: true });
	await insertProfiles(client, [
		{ id: "profile-1", userId: "user-1", name: "Ann" },
		{ id: "profile-2", userId: "user-1", name: "Bob" },
	]);
	await insertLibraries(client, { id: "lib-tv", name: "TV", type: "tv_shows" });
	await insertMetadata(client, [
		{
			id: "show-1",
			stableKey: "show-1",
			title: "Show",
			type: "tv_show",
			releaseDate: "2026-01-01",
			latestMediaCreatedAt: new Date(),
		},
		{
			id: "show-2",
			stableKey: "show-2",
			title: "Other show",
			type: "tv_show",
			releaseDate: "2026-01-01",
			latestMediaCreatedAt: new Date(),
		},
	]);
	await insertSeasons(client, { id: "season-1", stableKey: "season-1", metadataId: "show-1", seasonNumber: 1 });
	await insertEpisodes(client, { id: "ep-1", stableKey: "ep-1", seasonId: "season-1", episodeNumber: 1, title: "Pilot" });
	await insertMediaFiles(client, [
		{
			id: "mf-1",
			libraryId: "lib-tv",
			metadataId: "show-1",
			episodeId: "ep-1",
			filePath: "/tv/e1.mkv",
			fileName: "e1.mkv",
			createdAt: new Date("2026-01-01T00:00:00.000Z"),
		},
		{
			id: "mf-2",
			libraryId: "lib-tv",
			metadataId: "show-1",
			episodeId: "ep-1",
			filePath: "/tv/e1-second.mkv",
			fileName: "e1-second.mkv",
			createdAt: new Date("2026-01-03T00:00:00.000Z"),
		},
		// A file of another title catalogued under this episode never counts.
		{
			id: "mf-other",
			libraryId: "lib-tv",
			metadataId: "show-2",
			episodeId: "ep-1",
			filePath: "/tv/e1-other.mkv",
			fileName: "e1-other.mkv",
			createdAt: new Date("2026-01-02T00:00:00.000Z"),
		},
	]);
	await insertPlaybackProgress(client, [
		{ id: "pg-1", profileId: "profile-1", mediaFileId: "mf-1", position: 42, duration: 100, completed: false },
		{ id: "pg-2", profileId: "profile-1", mediaFileId: "mf-2", position: 7, duration: 100, completed: true },
		{ id: "pg-3", profileId: "profile-1", mediaFileId: "mf-other", position: 999, duration: 100, completed: false },
		{ id: "pg-4", profileId: "profile-2", mediaFileId: "mf-1", position: 1, duration: 100, completed: false },
	]);

	const { result, statements } = await countStatements(db.sqlite(), () => findEpisodeProgressData("ep-1", "season-1", "profile-1"));

	expect(result.season).toEqual({ metadataId: "show-1", metadataType: "tv_show" });
	// Media-file creation order; the other title's file and the other profile's row stay out.
	expect(result.rows.map((row) => [row.mediaFileId, row.position, row.duration, row.completed])).toEqual([
		["mf-1", 42, 100, false],
		["mf-2", 7, 100, true],
	]);
	expect(statements).toHaveLength(2);
	expect(statements[1]).toContain('INDEXED BY "media_files_episode_idx"');
});
