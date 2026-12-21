import type { MetadataType } from "@reelvault/sdk/common";

import {
	cosineSimilarity,
	normalizeRecommendationVector,
	type RecommendationFeatureKind,
} from "@/utils/recommendation/recommendation-feature.utils";

import { type RecommendationSeed, type RecommendationSeedSet, typeShareOf } from "./recommendation-seed.builder";
import {
	combineRecommendationVectors,
	type RecommendationItemVector,
	topRecommendationFeatures,
	type WeightedRecommendationFeature,
} from "./recommendation-vector.builder";
import { RECOMMENDATION_MIN_SEED_WEIGHT, RECOMMENDATION_THEME_SPECIFICITY } from "./recommendation.constants";

export interface RecommendationSeedVector {
	seed: RecommendationSeed;
	vector: RecommendationItemVector;
}

function isThemeKind(kind: RecommendationFeatureKind): boolean {
	return kind === "genre" || kind === "keyword" || kind === "collection";
}

/**
 * A theme projection is a pure function of an immutable vector, and the same
 * vector is projected when building the taste profile, the seed theme vectors,
 * the similarity scale and each candidate's score. Keys are weak, so retired
 * vectors are collected with the request that produced them.
 */
const themeVectorCache = new WeakMap<RecommendationItemVector, RecommendationItemVector>();

/** The centroid carries taste (themes only); credits stay on the full seed vectors. */
export function themesOnlyVector(vector: RecommendationItemVector): RecommendationItemVector {
	const cached = themeVectorCache.get(vector);
	if (cached) return cached;

	const weights = new Map<string, number>();
	for (const [key, weight] of vector.weights) {
		const feature = vector.features.get(key);
		if (feature && isThemeKind(feature.kind)) weights.set(key, weight);
	}

	const normalized = normalizeRecommendationVector(weights, vector.interner);
	const features = new Map<string, WeightedRecommendationFeature>();
	for (const [key, weight] of normalized.weights) {
		const feature = vector.features.get(key);
		if (feature) features.set(key, { ...feature, weight });
	}

	const projection = {
		...vector,
		weights: normalized.weights,
		norm: normalized.norm,
		features,
		featureIds: normalized.featureIds,
		interner: normalized.interner,
	};
	themeVectorCache.set(vector, projection);
	return projection;
}

export interface RecommendationTasteProfile {
	/** Themes-only centroid (genres, keywords, collections): the taste a candidate is compared with. */
	positiveVector: RecommendationItemVector;
	/**
	 * Centroid of the full seed vectors, credits included. Shared-evidence
	 * checks, candidate generation and reasons read it, so a director or cast
	 * member the profile keeps watching counts even though it is not a theme.
	 */
	evidenceVector: RecommendationItemVector;
	negativeVector: RecommendationItemVector | null;
	typeShare: Record<MetadataType, number>;
	seedCount: number;
	confidence: number;
	seedVectors: RecommendationSeedVector[];
	/**
	 * The same seeds reduced to their themes, in the same order. "Resembles a
	 * watched title" is judged on these, so it does not depend on how many crew
	 * and cast a provider lists (TMDB lists about a hundred people, others a few).
	 */
	seedThemeVectors: RecommendationSeedVector[];
	/** Strongest evidence features of every kind; candidate generation reads them. */
	positiveFeatures: WeightedRecommendationFeature[];
	specificFeatureCount: number;
	preferredYear: number | null;
	totalTitles: number;
}

/**
 * Builds the content-based taste profile: a weighted centroid of the seed
 * vectors plus a separate negative centroid for explicit dislikes. The two are
 * never subtracted into one vector because a candidate can legitimately share
 * a genre with a disliked title while sharing a keyword with a loved one.
 */
export function buildRecommendationTasteProfile(
	seedSet: RecommendationSeedSet,
	vectorsByMetadataId: ReadonlyMap<string, RecommendationItemVector>,
	totalTitles: number,
): RecommendationTasteProfile | null {
	const positiveEntries: Array<{ vector: RecommendationItemVector; weight: number }> = [];
	const seedVectors: RecommendationSeedVector[] = [];
	const allSeeds = seedSet.positive.length > 0 ? seedSet.positive : seedSet.defaultList;
	const strongSeeds = allSeeds.filter((seed) => seed.weight >= RECOMMENDATION_MIN_SEED_WEIGHT);
	const seeds = strongSeeds.length > 0 ? strongSeeds : allSeeds;

	for (const seed of seeds) {
		const vector = vectorsByMetadataId.get(seed.metadataId);
		if (!vector || vector.norm === 0) continue;

		positiveEntries.push({ vector, weight: seed.weight });
		seedVectors.push({ seed, vector });
	}

	if (positiveEntries.length === 0) return null;

	const negativeEntries: Array<{ vector: RecommendationItemVector; weight: number }> = [];
	for (const seed of seedSet.negative) {
		const vector = vectorsByMetadataId.get(seed.metadataId);
		if (vector && vector.norm > 0) negativeEntries.push({ vector, weight: seed.weight });
	}

	let positiveVector = combineRecommendationVectors(
		"recommendation-profile",
		positiveEntries.map((entry) => ({ ...entry, vector: themesOnlyVector(entry.vector) })),
	);
	if (positiveVector.norm === 0) {
		positiveVector = combineRecommendationVectors("recommendation-profile", positiveEntries);
	}
	const evidenceVector = combineRecommendationVectors("recommendation-evidence", positiveEntries);
	let negativeVector: RecommendationItemVector | null = null;
	if (negativeEntries.length > 0) {
		negativeVector = combineRecommendationVectors("recommendation-negative-profile", negativeEntries);
	}
	const positiveFeatures = topRecommendationFeatures(evidenceVector, 80);
	const specificFeatureCount = positiveFeatures.filter(
		(feature) => feature.kind !== "genre" && feature.specificity >= RECOMMENDATION_THEME_SPECIFICITY,
	).length;

	seedVectors.sort((left, right) => right.seed.weight - left.seed.weight);
	const seedThemeVectors = seedVectors.map((entry) => ({ seed: entry.seed, vector: themesOnlyVector(entry.vector) }));

	return {
		positiveVector,
		evidenceVector,
		negativeVector,
		typeShare: typeShareOf(seeds),
		seedCount: positiveEntries.length,
		confidence: seedSet.positive.length > 0 ? Math.min(1, positiveEntries.length / 3) : Math.min(0.5, positiveEntries.length / 6),
		seedVectors,
		seedThemeVectors,
		positiveFeatures,
		specificFeatureCount,
		preferredYear: seedSet.preferredYear,
		totalTitles,
	};
}

/** Ascending slots holding the largest similarities offered so far. */
interface TopThreeSimilarities {
	count: number;
	smallest: number;
	middle: number;
	largest: number;
}

/** Offers one similarity to the top three, dropping the smallest once three are held. */
function offerTopThreeSimilarity(top: TopThreeSimilarities, similarity: number): void {
	if (top.count === 0) {
		top.smallest = similarity;
		top.count = 1;
		return;
	}
	if (top.count === 1) {
		if (similarity < top.smallest) {
			top.middle = top.smallest;
			top.smallest = similarity;
		} else {
			top.middle = similarity;
		}
		top.count = 2;
		return;
	}
	if (top.count === 2) {
		if (similarity < top.smallest) {
			top.largest = top.middle;
			top.middle = top.smallest;
			top.smallest = similarity;
		} else if (similarity < top.middle) {
			top.largest = top.middle;
			top.middle = similarity;
		} else {
			top.largest = similarity;
		}
		top.count = 3;
		return;
	}
	if (similarity > top.smallest) {
		if (similarity >= top.largest) {
			top.smallest = top.middle;
			top.middle = top.largest;
			top.largest = similarity;
		} else if (similarity >= top.middle) {
			top.smallest = top.middle;
			top.middle = similarity;
		} else {
			top.smallest = similarity;
		}
	}
}

/** Mean similarity to the strongest seeds: keeps distinct taste buckets alive. */
export function seedSimilarity(
	candidate: RecommendationItemVector,
	seedVectors: readonly RecommendationSeedVector[],
	limit: number,
): number {
	if (seedVectors.length === 0) return 0;

	if (limit === 3) {
		// The production caller's top 3 in scalar slots: no array is built or
		// re-sorted per seed. Summed smallest first, from 0, exactly like
		// reducing the sorted array.
		const topThree: TopThreeSimilarities = { count: 0, smallest: 0, middle: 0, largest: 0 };
		for (const entry of seedVectors) {
			offerTopThreeSimilarity(topThree, cosineSimilarity(candidate, entry.vector));
		}

		let sum = 0;
		sum += topThree.smallest;
		if (topThree.count > 1) sum += topThree.middle;
		if (topThree.count > 2) sum += topThree.largest;

		return sum / topThree.count;
	}

	const top: number[] = [];
	for (const entry of seedVectors) {
		const similarity = cosineSimilarity(candidate, entry.vector);
		if (top.length < limit) {
			top.push(similarity);
			top.sort((left, right) => left - right);
		} else if (similarity > (top[0] ?? 0)) {
			top[0] = similarity;
			top.sort((left, right) => left - right);
		}
	}

	if (top.length === 0) return 0;

	return top.reduce((sum, value) => sum + value, 0) / top.length;
}

type ClosestSeedMatch = { id: string; similarity: number } | null;

/**
 * One closest-seed answer per (seed list, candidate) pair: the Discover build
 * asks the same pair once in the similarity-scale pass and once per candidate
 * in the scorer. The seed list is the profile's immutable array, so its
 * identity is the guard; both maps are weak, so entries retire with the
 * request that built them. The answer object is shared and must only be read.
 */
const closestSeedCache = new WeakMap<readonly RecommendationSeedVector[], WeakMap<RecommendationItemVector, ClosestSeedMatch>>();

function closestSeedCacheFor(seedVectors: readonly RecommendationSeedVector[]): WeakMap<RecommendationItemVector, ClosestSeedMatch> {
	const existing = closestSeedCache.get(seedVectors);
	if (existing) return existing;

	const created = new WeakMap<RecommendationItemVector, ClosestSeedMatch>();
	closestSeedCache.set(seedVectors, created);
	return created;
}

/** Closest single seed, used both for qualification and for slate bucket coverage. */
export function closestSeed(candidate: RecommendationItemVector, seedVectors: readonly RecommendationSeedVector[]): ClosestSeedMatch {
	const cache = closestSeedCacheFor(seedVectors);
	const cached = cache.get(candidate);
	if (cached !== undefined) return cached;

	let best: ClosestSeedMatch = null;
	for (const entry of seedVectors) {
		const similarity = cosineSimilarity(candidate, entry.vector);
		if (best === null || similarity > best.similarity) best = { id: entry.seed.metadataId, similarity };
	}
	cache.set(candidate, best);

	return best;
}
