import { beforeEach, expect, test } from "bun:test";
import {
	insertEpisodes,
	insertLibraries,
	insertMediaFiles,
	insertMetadata,
	insertPlaybackProgress,
	insertProfiles,
	insertSeasons,
	insertUsers,
	insertWatchedHistory,
} from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { findMetadataDetailsData, preparedDetailsData } from "./smart-play.reader";

const db = useTestDatabase();

const CREATED = new Date("2026-01-05T08:00:00.000Z");
const UPDATED = new Date("2026-02-06T09:30:00.000Z");

beforeEach(async () => {
	const client = db.client();
	await insertLibraries(client, { id: "lib-tv", name: "TV", type: "tv_shows" });
	await insertUsers(client, { id: "user-1", name: "Ann", email: "ann@example.test", emailVerified: true });
	await insertProfiles(client, [
		{ id: "profile-1", userId: "user-1", name: "Ann" },
		{ id: "profile-2", userId: "user-1", name: "Ben" },
	]);
	await insertMetadata(client, { id: "meta-series", stableKey: "series:1", title: "Series", type: "tv_show", releaseDate: "2026-01-01" });
	// Inserted out of season order on purpose: the bundle must order them itself.
	await insertSeasons(client, [
		{
			id: "season-2",
			stableKey: "season:2",
			metadataId: "meta-series",
			seasonNumber: 2,
			name: "Season 2",
			createdAt: CREATED,
			updatedAt: UPDATED,
		},
		{
			id: "season-1",
			stableKey: "season:1",
			metadataId: "meta-series",
			seasonNumber: 1,
			name: "Season 1",
			overview: "First season",
			airDate: "2026-01-01",
			status: "released",
			createdAt: CREATED,
			updatedAt: UPDATED,
		},
		{ id: "season-0", stableKey: "season:0", metadataId: "meta-series", seasonNumber: 0, createdAt: CREATED, updatedAt: UPDATED },
	]);
	await insertEpisodes(client, [
		{
			id: "ep-s1e2",
			stableKey: "episode:s1e2",
			seasonId: "season-1",
			episodeType: "regular",
			episodeNumber: 2,
			title: "Second",
			createdAt: CREATED,
			updatedAt: UPDATED,
		},
		{
			id: "ep-s1e1",
			stableKey: "episode:s1e1",
			seasonId: "season-1",
			episodeType: "regular",
			episodeNumber: 1,
			absoluteNumber: 3,
			title: "Pilot",
			overview: "The pilot",
			airDate: "2026-01-01",
			createdAt: CREATED,
			updatedAt: UPDATED,
		},
		{
			id: "ep-s0",
			stableKey: "episode:s0",
			seasonId: "season-0",
			episodeType: "special",
			episodeNumber: 0,
			createdAt: CREATED,
			updatedAt: UPDATED,
		},
	]);
	await insertMediaFiles(client, [
		{
			id: "mf-1",
			libraryId: "lib-tv",
			metadataId: "meta-series",
			episodeId: "ep-s1e1",
			filePath: "/tv/pilot.mkv",
			fileName: "pilot.mkv",
			formatName: "matroska",
			duration: 1800,
			size: 700,
			sourceMtimeMs: 42,
			bitRate: 900,
			source: "bluray",
			edition: "director",
			qualityTag: "1080p",
			isDefault: true,
			isEnabled: false,
			createdAt: CREATED,
			updatedAt: UPDATED,
		},
		{ id: "mf-2", libraryId: "lib-tv", metadataId: "meta-series", episodeId: "ep-s1e2", filePath: "/tv/e2.mkv", fileName: "e2.mkv" },
	]);
	await insertPlaybackProgress(client, [
		{
			profileId: "profile-1",
			mediaFileId: "mf-1",
			position: 10,
			duration: 1800,
			completed: false,
			updatedAt: new Date("2026-03-01T00:00:00.000Z"),
		},
		{
			profileId: "profile-1",
			mediaFileId: "mf-2",
			position: 1800,
			duration: 1800,
			completed: true,
			updatedAt: new Date("2026-03-02T00:00:00.000Z"),
		},
		{
			profileId: "profile-2",
			mediaFileId: "mf-1",
			position: 99,
			duration: 1800,
			completed: false,
			updatedAt: new Date("2026-03-03T00:00:00.000Z"),
		},
	]);
	await insertWatchedHistory(client, { profileId: "profile-1", mediaFileId: "mf-2", watchedAt: new Date("2026-03-02T00:00:00.000Z") });
});

test("returns full season, episode and media rows in season and episode order", async () => {
	const data = await findMetadataDetailsData("meta-series", "profile-1");

	expect(data.seasons.map((season) => season.id)).toEqual(["season-0", "season-1", "season-2"]);
	expect(data.seasons[1]).toMatchObject({
		id: "season-1",
		stableKey: "season:1",
		metadataId: "meta-series",
		imageId: null,
		seasonNumber: 1,
		name: "Season 1",
		overview: "First season",
		airDate: "2026-01-01",
		status: "released",
		createdAt: CREATED,
		updatedAt: UPDATED,
	});
	expect(data.episodes.map((episode) => episode.id)).toEqual(["ep-s0", "ep-s1e1", "ep-s1e2"]);
	expect(data.episodes[1]).toMatchObject({
		id: "ep-s1e1",
		stableKey: "episode:s1e1",
		seasonId: "season-1",
		imageId: null,
		episodeType: "regular",
		episodeNumber: 1,
		absoluteNumber: 3,
		title: "Pilot",
		overview: "The pilot",
		airDate: "2026-01-01",
		createdAt: CREATED,
		updatedAt: UPDATED,
	});
	expect(data.episodes[0]?.episodeType).toBe("special");

	const pilotFile = data.mediaFiles.find((file) => file.id === "mf-1");
	expect(pilotFile).toMatchObject({
		isDefault: true,
		isEnabled: false,
		createdAt: CREATED,
		updatedAt: UPDATED,
		id: "mf-1",
		libraryId: "lib-tv",
		metadataId: "meta-series",
		movieId: null,
		episodeId: "ep-s1e1",
		filePath: "/tv/pilot.mkv",
		fileName: "pilot.mkv",
		formatName: "matroska",
		duration: 1800,
		size: 700,
		sourceMtimeMs: 42,
		bitRate: 900,
		source: "bluray",
		edition: "director",
		qualityTag: "1080p",
	});
	expect(data.mediaFiles.map((file) => file.id).toSorted()).toEqual(["mf-1", "mf-2"]);
});

test("returns the viewer's progress newest first and reports the title watched", async () => {
	const data = await findMetadataDetailsData("meta-series", "profile-1");

	expect(data.progressRows.map((row) => row.mediaFileId)).toEqual(["mf-2", "mf-1"]);
	expect(data.progressRows[0]).toMatchObject({
		mediaFileId: "mf-2",
		episodeId: "ep-s1e2",
		movieId: null,
		position: 1800,
		duration: 1800,
		completed: true,
		updatedAt: new Date("2026-03-02T00:00:00.000Z"),
	});
	expect(data.isWatched).toBe(true);
});

test("keeps another profile's progress and watched state out of the viewer's bundle", async () => {
	const data = await findMetadataDetailsData("meta-series", "profile-2");

	expect(data.progressRows.map((row) => [row.mediaFileId, row.position])).toEqual([["mf-1", 99]]);
	expect(data.isWatched).toBe(false);
	expect(data.seasons.map((season) => season.seasonNumber)).toEqual([0, 1, 2]);
});

test("reads the watched flag as a number, not a bigint", async () => {
	const [watched] = await preparedDetailsData(db.client()).execute({ metadataId: "meta-series", profileId: "profile-1" });
	const [unwatched] = await preparedDetailsData(db.client()).execute({ metadataId: "meta-series", profileId: "profile-2" });

	expect(typeof watched?.isWatched).toBe("number");
	expect(watched?.isWatched).toBe(1);
	expect(unwatched?.isWatched).toBe(0);
});

test("returns the catalog rows with no viewer state when no profile is given", async () => {
	const data = await findMetadataDetailsData("meta-series", undefined);

	expect(data.progressRows).toEqual([]);
	expect(data.isWatched).toBe(false);
	expect(data.episodes.map((episode) => episode.id)).toEqual(["ep-s0", "ep-s1e1", "ep-s1e2"]);
});
