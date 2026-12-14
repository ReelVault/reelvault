import { describe, expect, test } from "bun:test";
import { type RecommendationFeatureStats, recommendationFeatureKey } from "@/utils/recommendation/recommendation-feature.utils";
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
