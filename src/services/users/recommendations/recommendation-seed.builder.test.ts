import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";

import type { RecommendationSeedRow } from "@/repositories/users/discover/discover-recommendations.reader";

import { buildRecommendationSeeds } from "./recommendation-seed.builder";

const NOW = 1_767_225_600_000;
const DAY_MS = 86_400_000;

beforeEach(() => {
	setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
});

afterEach(() => {
	setSystemTime();
});

function seed(overrides: Partial<RecommendationSeedRow> = {}): RecommendationSeedRow {
	return {
		metadataId: "title",
		type: "movie",
		status: null,
		releaseDate: "2000-01-01",
		watchedEpisodes: 0,
		totalEpisodes: null,
		watchCount: 0,
		lastWatchedAt: null,
		completionRatio: 0,
		isFullWatch: false,
		rating: null,
		defaultListAddedAt: null,
		...overrides,
	};
}

describe("recommendation seeds", () => {
	test("weights a 20-of-20 binge watched now at full strength", () => {
		const input = seed({
			type: "tv_show",
			watchedEpisodes: 20,
			totalEpisodes: 20,
			watchCount: 1,
			lastWatchedAt: NOW,
			completionRatio: 1,
			isFullWatch: true,
		});

		const result = buildRecommendationSeeds([input], NOW);

		expect(result.positive).toHaveLength(1);
		expect(result.positive[0]?.metadataId).toBe("title");
		expect(result.positive[0]?.type).toBe("tv_show");
		expect(result.positive[0]?.weight).toBeCloseTo(1, 10);
		expect(result.positive[0]?.defaultListOnly).toBeFalse();
	});

	test("preferred year rejects implausible dates and accepts a plausible one", () => {
		const watched = (releaseDate: string) =>
			seed({ releaseDate, watchCount: 1, completionRatio: 1, isFullWatch: true, lastWatchedAt: NOW });

		expect(buildRecommendationSeeds([watched("1800-01-01")], NOW).preferredYear).toBeNull();
		expect(buildRecommendationSeeds([watched("1801-01-01")], NOW).preferredYear).toBe(1801);
	});

	test("weights a 5-of-10 show at 0.65", () => {
		const input = seed({
			type: "tv_show",
			watchedEpisodes: 5,
			totalEpisodes: 10,
			watchCount: 1,
			lastWatchedAt: NOW,
			completionRatio: 0.5,
		});

		const result = buildRecommendationSeeds([input], NOW);

		expect(result.positive).toHaveLength(1);
		expect(result.positive[0]?.weight).toBeCloseTo(0.65, 10);
	});

	test("keeps a 1-of-20 drop as a weak positive a hundred days later", () => {
		const input = seed({
			type: "tv_show",
			watchedEpisodes: 1,
			totalEpisodes: 20,
			watchCount: 1,
			lastWatchedAt: NOW - 100 * DAY_MS,
			completionRatio: 0.05,
		});

		const result = buildRecommendationSeeds([input], NOW);

		expect(result.positive).toHaveLength(1);
		expect(result.positive[0]?.weight).toBeCloseTo(0.1225168493, 8);
		expect(result.negative).toEqual([]);
	});

	test("turns an explicit zero rating into a dislike and no positive seed", () => {
		const input = seed({
			rating: 0,
			watchedEpisodes: 1,
			totalEpisodes: 10,
			watchCount: 1,
			lastWatchedAt: NOW,
			completionRatio: 0.1,
		});

		const result = buildRecommendationSeeds([input], NOW);

		expect(result.positive).toEqual([]);
		expect(result.negative).toEqual([{ metadataId: "title", type: "movie", weight: 1, defaultListOnly: false }]);
	});

	test("files an unwatched saved title under defaultList, never positive", () => {
		const input = seed({ defaultListAddedAt: new Date(NOW) });

		const result = buildRecommendationSeeds([input], NOW);

		expect(result.positive).toEqual([]);
		expect(result.defaultList).toHaveLength(1);
		expect(result.defaultList[0]?.type).toBe("movie");
		expect(result.defaultList[0]?.weight).toBeCloseTo(0.15, 10);
		expect(result.defaultList[0]?.defaultListOnly).toBeTrue();
	});

	test("counts a watched title once even when it is also on the default list", () => {
		const input = seed({
			defaultListAddedAt: new Date(NOW),
			watchedEpisodes: 10,
			totalEpisodes: 10,
			watchCount: 1,
			lastWatchedAt: NOW,
			completionRatio: 1,
			isFullWatch: true,
		});

		const result = buildRecommendationSeeds([input], NOW);

		expect(result.defaultList).toEqual([]);
		expect(result.positive).toHaveLength(1);
		expect(result.positive[0]?.weight).toBeCloseTo(1, 10);
	});
});

describe("recommendation seed aggregates", () => {
	test("derives type share from watched seeds alone", () => {
		const movie = seed({
			metadataId: "movie",
			watchedEpisodes: 10,
			totalEpisodes: 10,
			watchCount: 1,
			lastWatchedAt: NOW,
			completionRatio: 1,
			isFullWatch: true,
		});
		const show = seed({
			metadataId: "show",
			type: "tv_show",
			watchedEpisodes: 5,
			totalEpisodes: 10,
			watchCount: 1,
			lastWatchedAt: NOW,
			completionRatio: 0.5,
		});
		const savedMovie = seed({ metadataId: "saved-movie", defaultListAddedAt: new Date(NOW) });

		const result = buildRecommendationSeeds([movie, show, savedMovie], NOW);

		expect(result.typeShare.movie).toBeCloseTo(0.6060606061, 8);
		expect(result.typeShare.tv_show).toBeCloseTo(0.3939393939, 8);
	});

	test("weights the preferred release year by each seed's strength", () => {
		const older = seed({
			metadataId: "older",
			releaseDate: "2000-01-01",
			watchedEpisodes: 10,
			totalEpisodes: 10,
			watchCount: 1,
			lastWatchedAt: NOW,
			completionRatio: 1,
			isFullWatch: true,
		});
		const newer = seed({
			metadataId: "newer",
			releaseDate: "2010-01-01",
			type: "tv_show",
			watchedEpisodes: 5,
			totalEpisodes: 10,
			watchCount: 1,
			lastWatchedAt: NOW,
			completionRatio: 0.5,
		});

		const result = buildRecommendationSeeds([older, newer], NOW);

		expect(result.preferredYear).toBeCloseTo(2003.9393939394, 8);
	});
});

describe("recommendation seed caps", () => {
	test("keeps the earliest sixty positive seeds when weights tie at the cap", () => {
		const inputs = Array.from({ length: 65 }, (_, index) =>
			seed({ metadataId: `seed-${index}`, watchCount: 1, completionRatio: 1, isFullWatch: true, lastWatchedAt: NOW }),
		);

		const result = buildRecommendationSeeds(inputs, NOW);

		expect(result.positive).toHaveLength(60);
		expect(result.positive[0]?.metadataId).toBe("seed-0");
		expect(result.positive[59]?.metadataId).toBe("seed-59");
		expect(result.positive.map((entry) => entry.metadataId)).not.toContain("seed-60");
	});

	test("keeps the earliest sixty default-list seeds when weights tie at the cap", () => {
		const inputs = Array.from({ length: 65 }, (_, index) => seed({ metadataId: `watch-${index}`, defaultListAddedAt: new Date(NOW) }));

		const result = buildRecommendationSeeds(inputs, NOW);

		expect(result.defaultList).toHaveLength(60);
		expect(result.defaultList[59]?.metadataId).toBe("watch-59");
		expect(result.defaultList.map((entry) => entry.metadataId)).not.toContain("watch-60");
	});

	test("keeps the earliest twenty negative seeds when weights tie at the cap", () => {
		const inputs = Array.from({ length: 25 }, (_, index) => seed({ metadataId: `neg-${index}`, rating: 0, lastWatchedAt: NOW }));

		const result = buildRecommendationSeeds(inputs, NOW);

		expect(result.negative).toHaveLength(20);
		expect(result.negative[19]?.metadataId).toBe("neg-19");
		expect(result.negative.map((entry) => entry.metadataId)).not.toContain("neg-20");
	});
});
