import { expect, test } from "bun:test";

import {
	insertEpisodes,
	insertLibraries,
	insertMediaFiles,
	insertMetadata,
	insertMovies,
	insertSeasons,
} from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { playlistTitlesReader } from "./playlist-titles.reader";

const db = useTestDatabase();

test("resolves movie and episode ids with their rating and playability", async () => {
	const client = db.client();
	await insertLibraries(client, { id: "lib-tv", name: "TV", type: "tv_shows" });
	await insertMetadata(client, [
		{ id: "meta-movie", stableKey: "movie:1", title: "Movie", type: "movie", releaseDate: "2026-01-01", contentRating: "PG-13" },
		{ id: "meta-series", stableKey: "series:1", title: "Series", type: "tv_show", releaseDate: "2026-01-01", contentRating: "TV-14" },
	]);
	await insertMovies(client, { id: "movie-1", stableKey: "movie:1", metadataId: "meta-movie" });
	await insertSeasons(client, { id: "season-1", metadataId: "meta-series", stableKey: "season:1", seasonNumber: 1 });
	await insertEpisodes(client, [
		{ id: "ep-1", seasonId: "season-1", stableKey: "episode:1", episodeNumber: 1 },
		{ id: "ep-2", seasonId: "season-1", stableKey: "episode:2", episodeNumber: 2 },
	]);
	await insertMediaFiles(client, [
		{ id: "mf-1", metadataId: "meta-movie", movieId: "movie-1", libraryId: "lib-tv", fileName: "m1.mkv", filePath: "/movies/m1.mkv" },
		{ id: "mf-2", metadataId: "meta-series", episodeId: "ep-1", libraryId: "lib-tv", fileName: "e1.mkv", filePath: "/tv/e1.mkv" },
		{
			id: "mf-3",
			metadataId: "meta-series",
			episodeId: "ep-2",
			libraryId: "lib-tv",
			fileName: "e2.mkv",
			filePath: "/tv/e2.mkv",
			isEnabled: false,
		},
	]);

	// A series id names no title: only movies and episodes resolve.
	const titles = await playlistTitlesReader.findByIds(["meta-movie", "ep-1", "ep-2", "meta-series"]);

	const keys = [...titles.keys()];
	expect(keys).toHaveLength(3);
	// Movie rows are read before episode rows, so every movie key precedes every episode key.
	expect(keys[0]).toBe("meta-movie");
	expect(keys.slice(1).toSorted()).toEqual(["ep-1", "ep-2"]);
	expect(titles.get("meta-movie")).toEqual({ id: "meta-movie", contentRating: "PG-13", playable: true });
	expect(titles.get("ep-1")).toEqual({ id: "ep-1", contentRating: "TV-14", playable: true });
	expect(titles.get("ep-2")).toEqual({ id: "ep-2", contentRating: "TV-14", playable: false });
});
