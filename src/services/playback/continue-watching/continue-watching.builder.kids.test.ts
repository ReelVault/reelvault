import { expect, test } from "bun:test";

import type { ContinueWatchingData } from "@/modules/streaming/streaming.types";

import { buildContinueWatching } from "./continue-watching.builder";

function movieData(): ContinueWatchingData {
	return {
		progressRows: [
			{
				mediaFileId: "file-r",
				metadataId: "movie-r",
				movieId: "movie-row-r",
				episodeId: null,
				position: 600,
				duration: 1200,
				completed: false,
				audioStreamIndex: null,
				subtitleId: null,
				updatedAt: new Date("2026-01-02T00:00:00Z"),
			},
			{
				mediaFileId: "file-g",
				metadataId: "movie-g",
				movieId: "movie-row-g",
				episodeId: null,
				position: 600,
				duration: 1200,
				completed: false,
				audioStreamIndex: null,
				subtitleId: null,
				updatedAt: new Date("2026-01-01T00:00:00Z"),
			},
		],
		metadataList: [
			{ id: "movie-r", title: "R", type: "movie", numberingMode: null, addedAt: new Date("2026-01-01T00:00:00Z") },
			{ id: "movie-g", title: "G", type: "movie", numberingMode: null, addedAt: new Date("2026-01-01T00:00:00Z") },
		],
		mediaFiles: [
			{
				id: "file-r",
				metadataId: "movie-r",
				movieId: "movie-row-r",
				episodeId: null,
				duration: 1200,
				isDefault: true,
				updatedAt: new Date("2026-01-01T00:00:00Z"),
			},
			{
				id: "file-g",
				metadataId: "movie-g",
				movieId: "movie-row-g",
				episodeId: null,
				duration: 1200,
				isDefault: true,
				updatedAt: new Date("2026-01-01T00:00:00Z"),
			},
		],
		seasons: [],
		episodes: [],
		backdrops: [],
	};
}

test("a rating filter removes an excluded title before the page is cut", () => {
	const data = movieData();

	const unfiltered = buildContinueWatching(data, 1);
	const filtered = buildContinueWatching(data, 1, 0, { ratingFilter: (metadataId) => metadataId !== "movie-r" });

	expect(unfiltered.map((item) => item.metadata.id)).toEqual(["movie-r"]);
	expect(filtered.map((item) => item.metadata.id)).toEqual(["movie-g"]);
});
