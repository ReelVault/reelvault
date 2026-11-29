import { describe, expect, test } from "bun:test";
import { effectiveEpisodeOrder, orderEpisodes, resolveEpisodeOrdering } from "./episode-order";

// Deliberately out of order: airing is c (1,2), a (2,1), b (1,1); absolute is a (1), b (2), c (3).
const episodes = [
	{ id: "ep-c", seasonNumber: 1, episodeNumber: 2, absoluteNumber: 3 },
	{ id: "ep-a", seasonNumber: 2, episodeNumber: 1, absoluteNumber: 1 },
	{ id: "ep-b", seasonNumber: 1, episodeNumber: 1, absoluteNumber: 2 },
];

describe("episode order policy", () => {
	test("airing order follows season then episode number", () => {
		expect(orderEpisodes(episodes, { mode: "airing", episodeIds: [] }).map((episode) => episode.id)).toEqual(["ep-b", "ep-c", "ep-a"]);
	});

	test("dvd order uses the stored season and episode numbers", () => {
		expect(orderEpisodes(episodes, { mode: "dvd", episodeIds: [] }).map((episode) => episode.id)).toEqual(["ep-b", "ep-c", "ep-a"]);
	});

	test("absolute order follows the absolute number", () => {
		expect(orderEpisodes(episodes, { mode: "absolute", episodeIds: [] }).map((episode) => episode.id)).toEqual(["ep-a", "ep-b", "ep-c"]);
	});

	test("absolute-only anime puts an unnumbered episode after the numbered ones", () => {
		const anime = [
			{ id: "anime-2", seasonNumber: 1, episodeNumber: 2, absoluteNumber: 2 },
			{ id: "anime-special", seasonNumber: 2, episodeNumber: 1, absoluteNumber: null },
			{ id: "anime-1", seasonNumber: 1, episodeNumber: 1, absoluteNumber: 1 },
		];

		expect(effectiveEpisodeOrder(anime, { mode: "absolute", episodeIds: [] })).toEqual(["anime-1", "anime-2", "anime-special"]);
	});

	test("manual order puts listed ids first and appends the rest in airing order", () => {
		expect(effectiveEpisodeOrder(episodes, { mode: "manual", episodeIds: ["ep-a", "ep-c"] })).toEqual(["ep-a", "ep-c", "ep-b"]);
	});

	test("a stored order wins over the title's numbering mode", () => {
		expect(resolveEpisodeOrdering({ "meta-1": { mode: "manual", episodeIds: ["ep-c"] } }, "meta-1", "absolute")).toEqual({
			mode: "manual",
			episodeIds: ["ep-c"],
		});
	});

	test("a title without a stored order keeps its absolute numbering mode", () => {
		expect(resolveEpisodeOrdering({}, "meta-1", "absolute")).toEqual({ mode: "absolute", episodeIds: [] });
		expect(resolveEpisodeOrdering({}, "meta-1", "seasonal")).toEqual({ mode: "airing", episodeIds: [] });
	});
});
