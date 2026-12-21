import type { MetadataType } from "@reelvault/sdk/common";

import { DAY } from "@/config/server/server.constants";
import type { RecommendationSeedRow } from "@/repositories/users/discover/discover-recommendations.reader";
import { topBy } from "@/utils/array/array.utils";
import { releaseYear } from "@/utils/media/media-match/normalize.utils";

import {
	RECOMMENDATION_DEFAULT_LIST_SHARE_CAP,
	RECOMMENDATION_DEFAULT_LIST_WEIGHT,
	RECOMMENDATION_MAX_NEGATIVE_SEEDS,
	RECOMMENDATION_MAX_SEEDS,
	RECOMMENDATION_SEED_DECAY,
	RECOMMENDATION_SEED_MAX_WEIGHT,
} from "./recommendation.constants";

export interface RecommendationSeed {
	metadataId: string;
	type: MetadataType;
	weight: number;
	defaultListOnly: boolean;
}

export interface RecommendationSeedSet {
	/** Watched or explicitly rated titles. */
	positive: RecommendationSeed[];
	/** Saved-but-unwatched titles: cold-start intent, never a substitute for viewing history. */
	defaultList: RecommendationSeed[];
	negative: RecommendationSeed[];
	typeShare: Record<MetadataType, number>;
	watchedWeight: number;
	defaultListWeight: number;
	preferredYear: number | null;
}

interface SeedAccumulator {
	positive: RecommendationSeed[];
	defaultList: RecommendationSeed[];
	watchedWeight: number;
	defaultListWeight: number;
	yearWeightedSum: number;
	yearWeight: number;
}

function recencyDecay(ageDays: number): number {
	const { slowHalfLifeDays, fastHalfLifeDays, slowShare, fastShare, floor } = RECOMMENDATION_SEED_DECAY;
	const slow = 0.5 ** (ageDays / slowHalfLifeDays);
	const fast = 0.5 ** (ageDays / fastHalfLifeDays);

	return Math.max(floor, slow * slowShare + fast * fastShare);
}

function decayForLastActivity(lastWatchedAt: number | null, defaultListAddedAt: Date | null, nowMs: number): number {
	const timestamp = lastWatchedAt ?? defaultListAddedAt?.getTime() ?? null;
	if (timestamp === null || timestamp <= 0) return 0.5;

	return recencyDecay(Math.max(0, (nowMs - timestamp) / DAY));
}

function televisionEngagement(input: RecommendationSeedRow): number {
	const total = Math.max(0, input.totalEpisodes ?? 0);
	const ratio = total > 0 ? Math.min(1, input.watchedEpisodes / total) : Math.min(1, input.watchedEpisodes / 8);

	if (input.watchedEpisodes >= 2) return 0.3 + 0.7 * ratio;
	if (input.watchedEpisodes === 1) return 0.2;
	if (input.completionRatio >= 0.5) return 0.2;

	return 0;
}

function movieEngagement(input: RecommendationSeedRow): 0 | 0.2 | 0.6 | 1 {
	const ratio = Math.max(input.completionRatio, input.isFullWatch ? 1 : 0);

	if (ratio >= 0.8) return 1;
	if (ratio >= 0.4) return 0.6;
	if (ratio >= 0.2) return 0.2;

	return 0;
}

function ratingMultiplier(rating: number | null): 1 | 1.3 {
	if (rating === 2) return 1.3;

	return 1;
}

function watchedEngagement(input: RecommendationSeedRow): number {
	const base = input.type === "tv_show" ? televisionEngagement(input) : movieEngagement(input);
	if (base <= 0) return 0;

	const playsPerEpisode = input.watchedEpisodes > 0 ? input.watchCount / input.watchedEpisodes : input.watchCount;
	const rewatchBonus = playsPerEpisode > 1.2 ? 0.1 * Math.log1p(playsPerEpisode - 1) : 0;

	return Math.min(RECOMMENDATION_SEED_MAX_WEIGHT, base * ratingMultiplier(input.rating) + rewatchBonus);
}

function addWatchedSeed(accumulator: SeedAccumulator, input: RecommendationSeedRow, decay: number): void {
	const engagement = watchedEngagement(input);
	if (engagement <= 0) return;

	const weight = engagement * decay;
	accumulator.positive.push({ metadataId: input.metadataId, type: input.type, weight, defaultListOnly: false });
	accumulator.watchedWeight += weight;

	const year = releaseYear(input.releaseDate, { minYear: 1801 }) ?? null;
	if (year !== null) {
		accumulator.yearWeightedSum += year * weight;
		accumulator.yearWeight += weight;
	}
}

function addDefaultListSeed(accumulator: SeedAccumulator, input: RecommendationSeedRow, decay: number): void {
	const weight = RECOMMENDATION_DEFAULT_LIST_WEIGHT * decay;
	accumulator.defaultList.push({ metadataId: input.metadataId, type: input.type, weight, defaultListOnly: true });
	accumulator.defaultListWeight += weight;
}

function buildPositiveSeeds(inputs: readonly RecommendationSeedRow[], nowMs: number): SeedAccumulator {
	const accumulator: SeedAccumulator = {
		positive: [],
		defaultList: [],
		watchedWeight: 0,
		defaultListWeight: 0,
		yearWeightedSum: 0,
		yearWeight: 0,
	};

	for (const input of inputs) {
		if (input.rating === 0) continue;

		const decay = decayForLastActivity(input.lastWatchedAt, input.defaultListAddedAt, nowMs);
		const hasViewed = input.watchedEpisodes > 0 || input.watchCount > 0 || input.completionRatio > 0.05;

		if (hasViewed) {
			addWatchedSeed(accumulator, input, decay);
			continue;
		}

		if (input.defaultListAddedAt) {
			addDefaultListSeed(accumulator, input, decay);
			continue;
		}

		if (input.rating === 2) {
			const weight = 0.35 * decay;
			accumulator.positive.push({ metadataId: input.metadataId, type: input.type, weight, defaultListOnly: false });
			accumulator.watchedWeight += weight;
		}
	}

	return accumulator;
}

function buildNegativeSeeds(inputs: readonly RecommendationSeedRow[], nowMs: number): RecommendationSeed[] {
	const negative: RecommendationSeed[] = [];

	for (const input of inputs) {
		if (input.rating !== 0) continue;

		const decay = decayForLastActivity(input.lastWatchedAt, input.defaultListAddedAt, nowMs);
		negative.push({ metadataId: input.metadataId, type: input.type, weight: 0.5 + 0.5 * decay, defaultListOnly: false });
	}

	return topBy(negative, RECOMMENDATION_MAX_NEGATIVE_SEEDS, (seed) => seed.weight);
}

function capDefaultListWeight(accumulator: SeedAccumulator): void {
	if (accumulator.watchedWeight <= 0) return;
	if (accumulator.defaultListWeight <= RECOMMENDATION_DEFAULT_LIST_SHARE_CAP * accumulator.watchedWeight) return;

	const scale = (RECOMMENDATION_DEFAULT_LIST_SHARE_CAP * accumulator.watchedWeight) / accumulator.defaultListWeight;
	for (const seed of accumulator.defaultList) {
		seed.weight *= scale;
	}
}

/** Weighted movie/show split of a seed list; an empty list is an even split. */
export function typeShareOf(seeds: readonly RecommendationSeed[]): Record<MetadataType, number> {
	let total = 0;
	let movie = 0;
	for (const seed of seeds) {
		total += seed.weight;
		if (seed.type === "movie") movie += seed.weight;
	}

	if (total <= 0) return { movie: 0.5, tv_show: 0.5 };

	return { movie: movie / total, tv_show: (total - movie) / total };
}

/**
 * Turns raw profile rows into signed seed weights. A binge does not outweigh a
 * whole profile (the show is one seed), a dropped show is not a negative
 * (only an explicit dislike is), and a default-list title never outweighs one
 * the profile actually watched.
 */
export function buildRecommendationSeeds(inputs: readonly RecommendationSeedRow[], nowMs: number): RecommendationSeedSet {
	const accumulator = buildPositiveSeeds(inputs, nowMs);
	capDefaultListWeight(accumulator);

	const positive = topBy(accumulator.positive, RECOMMENDATION_MAX_SEEDS, (seed) => seed.weight);
	const defaultList = topBy(accumulator.defaultList, RECOMMENDATION_MAX_SEEDS, (seed) => seed.weight);

	return {
		positive,
		defaultList,
		negative: buildNegativeSeeds(inputs, nowMs),
		typeShare: typeShareOf(positive.length > 0 ? positive : defaultList),
		watchedWeight: accumulator.watchedWeight,
		defaultListWeight: accumulator.defaultListWeight,
		preferredYear: accumulator.yearWeight > 0 ? accumulator.yearWeightedSum / accumulator.yearWeight : null,
	};
}
