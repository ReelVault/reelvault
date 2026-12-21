import { describe, expect, test } from "bun:test";

import type { EpisodeOrdering } from "@/config/playback-rules.config";

import { effectiveEpisodeOrder, orderEpisodes, resolveEpisodeOrdering } from "./episode-order.resolver";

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

	test("orders an episode numbered zero before episode one", () => {
		const season = [
			{ id: "ep-one", seasonNumber: 1, episodeNumber: 1 },
			{ id: "ep-zero", seasonNumber: 1, episodeNumber: 0 },
		];

		expect(effectiveEpisodeOrder(season, { mode: "airing", episodeIds: [] })).toEqual(["ep-zero", "ep-one"]);
	});

	test("a zero episode number and an episode with no number keep their stored order", () => {
		const zero = { id: "ep-zero", seasonNumber: 1, episodeNumber: 0 };
		const nullNumber = { id: "ep-null", seasonNumber: 1, episodeNumber: null };
		const missingNumber = { id: "ep-missing", seasonNumber: 1 };

		expect(effectiveEpisodeOrder([zero, nullNumber], { mode: "airing", episodeIds: [] })).toEqual(["ep-zero", "ep-null"]);
		expect(effectiveEpisodeOrder([zero, missingNumber], { mode: "airing", episodeIds: [] })).toEqual(["ep-zero", "ep-missing"]);
	});

	test("absolute order places absolute episode zero before the episodes after it", () => {
		const anime = [
			{ id: "anime-1", seasonNumber: 1, episodeNumber: 2, absoluteNumber: 1 },
			{ id: "anime-0", seasonNumber: 1, episodeNumber: 1, absoluteNumber: 0 },
		];

		expect(effectiveEpisodeOrder(anime, { mode: "absolute", episodeIds: [] })).toEqual(["anime-0", "anime-1"]);
		expect(effectiveEpisodeOrder(anime.toReversed(), { mode: "absolute", episodeIds: [] })).toEqual(["anime-0", "anime-1"]);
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

	test("a repeated manual id keeps its last rank", () => {
		const numbered = [
			{ id: "ep-a", seasonNumber: 1, episodeNumber: 1 },
			{ id: "ep-b", seasonNumber: 1, episodeNumber: 2 },
			{ id: "ep-c", seasonNumber: 1, episodeNumber: 3 },
		];

		expect(effectiveEpisodeOrder(numbered, { mode: "manual", episodeIds: ["ep-b", "ep-a", "ep-b"] })).toEqual(["ep-a", "ep-b", "ep-c"]);
	});
});

describe("episode order ties and missing numbers", () => {
	test("an empty episode list stays empty in manual order", () => {
		expect(effectiveEpisodeOrder([], { mode: "manual", episodeIds: ["ep-a"] })).toEqual([]);
	});

	test("a single episode keeps its place in absolute order", () => {
		const only = [{ id: "ep-only", seasonNumber: 2, episodeNumber: 1, absoluteNumber: null }];

		expect(effectiveEpisodeOrder(only, { mode: "absolute", episodeIds: [] })).toEqual(["ep-only"]);
	});

	test("episodes with duplicate numbers keep their stored order", () => {
		const dubbed = [
			{ id: "ep-dub-first", seasonNumber: 1, episodeNumber: 1 },
			{ id: "ep-dub-second", seasonNumber: 1, episodeNumber: 1 },
			{ id: "ep-dub-third", seasonNumber: 1, episodeNumber: 1 },
		];

		expect(effectiveEpisodeOrder(dubbed, { mode: "airing", episodeIds: [] })).toEqual(["ep-dub-first", "ep-dub-second", "ep-dub-third"]);
	});

	test("episodes without a season number sort before season one", () => {
		const unnumbered = [
			{ id: "ep-season-one", seasonNumber: 1, episodeNumber: 1 },
			{ id: "ep-no-season-e2", episodeNumber: 2 },
			{ id: "ep-no-season-e1", episodeNumber: 1 },
		];

		expect(effectiveEpisodeOrder(unnumbered, { mode: "airing", episodeIds: [] })).toEqual([
			"ep-no-season-e1",
			"ep-no-season-e2",
			"ep-season-one",
		]);
	});

	test("season zero specials sort before season one in airing order", () => {
		const withSpecial = [
			{ id: "ep-s1e1", seasonNumber: 1, episodeNumber: 1 },
			{ id: "ep-special", seasonNumber: 0, episodeNumber: 1 },
		];

		expect(effectiveEpisodeOrder(withSpecial, { mode: "airing", episodeIds: [] })).toEqual(["ep-special", "ep-s1e1"]);
	});

	test("absolute order falls back to season and episode number when absolute numbers tie", () => {
		const tied = [
			{ id: "ep-s2", seasonNumber: 2, episodeNumber: 1, absoluteNumber: 5 },
			{ id: "ep-s1", seasonNumber: 1, episodeNumber: 9, absoluteNumber: 5 },
		];

		expect(effectiveEpisodeOrder(tied, { mode: "absolute", episodeIds: [] })).toEqual(["ep-s1", "ep-s2"]);
	});

	test("unlisted episodes with tied numbers keep their stored order after manual titles", () => {
		const pool = [
			{ id: "ep-unlisted-first", seasonNumber: 1, episodeNumber: 1 },
			{ id: "ep-listed", seasonNumber: 1, episodeNumber: 3 },
			{ id: "ep-unlisted-second", seasonNumber: 1, episodeNumber: 1 },
		];

		expect(effectiveEpisodeOrder(pool, { mode: "manual", episodeIds: ["ep-listed"] })).toEqual([
			"ep-listed",
			"ep-unlisted-first",
			"ep-unlisted-second",
		]);
	});

	test("manual order with supplied seasons keeps tied unlisted episodes in stored order", () => {
		const pool = [
			{ id: "ep-first", episodeNumber: 1 },
			{ id: "ep-second", episodeNumber: 1 },
			{ id: "ep-listed", episodeNumber: 2 },
		];

		expect(orderEpisodes(pool, { mode: "manual", episodeIds: ["ep-listed"] }, [1, 1, 1]).map((episode) => episode.id)).toEqual([
			"ep-listed",
			"ep-first",
			"ep-second",
		]);
	});
});

describe("episode order supplied seasons and stored preferences", () => {
	test("orders by caller-provided season numbers when episodes carry none", () => {
		const unnumbered = [
			{ id: "ep-s2e1", episodeNumber: 1 },
			{ id: "ep-s1e2", episodeNumber: 2 },
			{ id: "ep-s1e1", episodeNumber: 1 },
		];

		expect(orderEpisodes(unnumbered, { mode: "airing", episodeIds: [] }, [2, 1, 1]).map((episode) => episode.id)).toEqual([
			"ep-s1e1",
			"ep-s1e2",
			"ep-s2e1",
		]);
	});

	test("orders a 300-episode series from reversed input in airing order", () => {
		const inOrder: Array<{ id: string; seasonNumber: number; episodeNumber: number; absoluteNumber: number }> = [];
		for (let index = 0; index < 300; index++) {
			inOrder.push({
				id: `ep-${index}`,
				seasonNumber: 1 + Math.floor(index / 30),
				episodeNumber: (index % 30) + 1,
				absoluteNumber: index + 1,
			});
		}
		const expectedIds: string[] = [];
		for (const episode of inOrder) expectedIds.push(episode.id);

		expect(orderEpisodes(inOrder.toReversed(), { mode: "airing", episodeIds: [] }).map((episode) => episode.id)).toEqual(expectedIds);
	});

	test("orders a 300-episode series by a reversed manual list", () => {
		const inOrder: Array<{ id: string; seasonNumber: number; episodeNumber: number; absoluteNumber: number }> = [];
		for (let index = 0; index < 300; index++) {
			inOrder.push({
				id: `ep-${index}`,
				seasonNumber: 1 + Math.floor(index / 30),
				episodeNumber: (index % 30) + 1,
				absoluteNumber: index + 1,
			});
		}
		const manualIds: string[] = [];
		for (let index = inOrder.length - 1; index >= 0; index--) manualIds.push(inOrder[index]?.id ?? "");

		expect(orderEpisodes(inOrder, { mode: "manual", episodeIds: manualIds }).map((episode) => episode.id)).toEqual(manualIds);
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

	test("normalizes a repeated stored order identically and recomputes a replaced stored order", () => {
		const stored: Record<string, EpisodeOrdering> = { "meta-1": { mode: "manual", episodeIds: ["ep-c", "ep-c", ""] } };
		const replacement: Record<string, EpisodeOrdering> = { "meta-1": { mode: "manual", episodeIds: ["ep-a"] } };

		expect(resolveEpisodeOrdering(stored, "meta-1", "absolute")).toEqual({ mode: "manual", episodeIds: ["ep-c"] });
		expect(resolveEpisodeOrdering(stored, "meta-1", "absolute")).toEqual({ mode: "manual", episodeIds: ["ep-c"] });
		expect(resolveEpisodeOrdering(replacement, "meta-1", "absolute")).toEqual({ mode: "manual", episodeIds: ["ep-a"] });
	});
});
