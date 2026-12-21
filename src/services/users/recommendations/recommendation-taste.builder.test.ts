import { describe, expect, test } from "bun:test";

import { recommendationFeatureKey, type RecommendationFeatureStats } from "@/utils/recommendation/recommendation-feature.utils";

import type { RecommendationSeedSet } from "./recommendation-seed.builder";
import {
	buildRecommendationTasteProfile,
	closestSeed,
	type RecommendationSeedVector,
	seedSimilarity,
} from "./recommendation-taste.builder";
import { buildRecommendationItemVector, type RecommendationItemVector } from "./recommendation-vector.builder";

function vector(weights: ReadonlyArray<readonly [string, number]>): RecommendationItemVector {
	return { metadataId: "title", weights: new Map(weights), norm: 1, features: new Map() };
}

function seedVector(weights: ReadonlyArray<readonly [string, number]>): RecommendationSeedVector {
	return {
		seed: { metadataId: "seed", type: "movie", weight: 1, defaultListOnly: false },
		vector: vector(weights),
	};
}

describe("closest seed", () => {
	test("returns full similarity for a vector identical to a seed", () => {
		const shared = recommendationFeatureKey("keyword", "medical-drama");
		const candidate = vector([[shared, 1]]);

		expect(closestSeed(candidate, [seedVector([[shared, 1]])])?.similarity).toBe(1);
	});

	test("returns zero similarity for a vector disjoint from every seed", () => {
		const candidate = vector([[recommendationFeatureKey("keyword", "medical-drama"), 1]]);
		const seed = seedVector([[recommendationFeatureKey("keyword", "street-racing"), 1]]);

		expect(closestSeed(candidate, [seed])?.similarity).toBe(0);
	});

	// Mutation caught: dropping the per-(seed list, candidate) memo makes the
	// second call build a fresh answer object instead of returning the first.
	test("reuses the closest seed computed for the same seed list and candidate", () => {
		const shared = recommendationFeatureKey("keyword", "medical-drama");
		const candidate = vector([[shared, 1]]);
		const seeds = [seedVector([[shared, 1]])];

		const first = closestSeed(candidate, seeds);
		const second = closestSeed(candidate, seeds);

		expect(first?.similarity).toBe(1);
		expect(second).toBe(first);
	});

	// Mutation caught: a memo keyed only by the seed list (no inner candidate
	// key) would answer the second candidate with the first candidate's seed.
	test("keeps closest seeds of different candidates apart for one seed list", () => {
		const shared = recommendationFeatureKey("keyword", "medical-drama");
		const seeds = [seedVector([[shared, 1]])];

		expect(closestSeed(vector([[shared, 1]]), seeds)?.similarity).toBe(1);
		expect(closestSeed(vector([[shared, 0.25]]), seeds)?.similarity).toBeCloseTo(0.25, 10);
	});

	// Mutation caught: keying the memo by candidate alone would answer the
	// second seed list with the first list's cached seed.
	test("keeps closest seeds of different seed lists apart", () => {
		const shared = recommendationFeatureKey("keyword", "medical-drama");
		const candidate = vector([[shared, 1]]);
		const half = seedVector([
			[shared, 0.5],
			[recommendationFeatureKey("keyword", "other"), Math.sqrt(0.75)],
		]);

		const first = closestSeed(candidate, [seedVector([[shared, 1]])]);
		const second = closestSeed(candidate, [half]);

		expect(first?.similarity).toBe(1);
		expect(second?.similarity).toBeCloseTo(0.5, 10);
	});
});

describe("seed similarity", () => {
	const shared = recommendationFeatureKey("keyword", "shared");
	const candidate = vector([[shared, 1]]);

	// A seed whose cosine similarity to the candidate is exactly `similarity`:
	// only the shared key contributes to the dot product.
	function seedWithSimilarity(similarity: number, otherKey: string): RecommendationSeedVector {
		return {
			seed: { metadataId: otherKey, type: "movie", weight: 1, defaultListOnly: false },
			vector: vector([
				[shared, similarity],
				[recommendationFeatureKey("keyword", otherKey), Math.sqrt(Math.max(0, 1 - similarity * similarity))],
			]),
		};
	}

	function seedsWithSimilarities(similarities: readonly number[]): RecommendationSeedVector[] {
		return similarities.map((similarity, index) => seedWithSimilarity(similarity, `seed-${index}`));
	}

	test("returns zero when there are no seeds", () => {
		expect(seedSimilarity(candidate, [], 3)).toBe(0);
	});

	test("averages the similarity of a single seed", () => {
		expect(seedSimilarity(candidate, seedsWithSimilarities([0.5]), 3)).toBe(0.5);
	});

	test("averages two seed similarities when fewer than three seeds exist", () => {
		expect(seedSimilarity(candidate, seedsWithSimilarities([0.75, 0.25]), 3)).toBe(0.5);
	});

	test("averages negative seed similarities over a short seed list", () => {
		expect(seedSimilarity(candidate, seedsWithSimilarities([-0.25, -0.75]), 3)).toBe(-0.5);
	});

	test("averages only the three largest seed similarities", () => {
		expect(seedSimilarity(candidate, seedsWithSimilarities([0, 1, 0.25, 0.75, 0.5]), 3)).toBe(0.75);
	});

	test("averages tied seed similarities at the top-three boundary", () => {
		expect(seedSimilarity(candidate, seedsWithSimilarities([0.5, 0.25, 0.5, 0.5, 0.25]), 3)).toBe(0.5);
	});

	test("keeps the largest seed similarity when every other similarity ties below it", () => {
		expect(seedSimilarity(candidate, seedsWithSimilarities([0.75, 0.75, 0.75, 0.25]), 3)).toBe(0.75);
	});

	test("averages the two largest seed similarities for a limit of two", () => {
		expect(seedSimilarity(candidate, seedsWithSimilarities([0.25, 1, 0.75]), 2)).toBe(0.875);
	});
});

describe("taste profile vectors", () => {
	const stats: RecommendationFeatureStats = {
		totalTitles: 100,
		documentFrequency: new Map([
			[recommendationFeatureKey("keyword", "heist"), 2],
			[recommendationFeatureKey("credit", "nolan"), 2],
		]),
		globalMeanRating: 6.5,
		roleWeights: new Map([["Director", 0.92]]),
	};
	const seedVectorOf = buildRecommendationItemVector(
		"seed",
		[
			{ metadataId: "seed", kind: "keyword", id: "heist", label: "heist" },
			{ metadataId: "seed", kind: "credit", id: "nolan", label: "Christopher Nolan", role: "Director" },
		],
		stats,
	);
	const seedSet: RecommendationSeedSet = {
		positive: [{ metadataId: "seed", type: "movie", weight: 1, defaultListOnly: false }],
		defaultList: [],
		negative: [],
		typeShare: { movie: 1, tv_show: 0 },
		watchedWeight: 1,
		defaultListWeight: 0,
		preferredYear: null,
	};

	test("keeps credits out of the taste centroid but in the evidence vector", () => {
		const profile = buildRecommendationTasteProfile(seedSet, new Map([["seed", seedVectorOf]]), stats.totalTitles);
		const director = recommendationFeatureKey("credit", "nolan");

		expect(profile?.positiveVector.features.has(director)).toBeFalse();
		expect(profile?.evidenceVector.features.has(director)).toBeTrue();
		expect(profile?.positiveFeatures.some((feature) => feature.kind === "credit")).toBeTrue();
	});
});
