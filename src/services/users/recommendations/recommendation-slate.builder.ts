import type { MetadataType } from "@reelvault/sdk/common";

import { cosineSimilarity } from "@/utils/recommendation/recommendation-feature.utils";

import type { RecommendationScore } from "./recommendation-score.utils";
import {
	RECOMMENDATION_MAX_ITEMS_PER_COLLECTION,
	RECOMMENDATION_MAX_ITEMS_PER_CREATOR,
	RECOMMENDATION_MIN_ITEMS_PER_GENRE,
	RECOMMENDATION_MMR_LAMBDA,
} from "./recommendation.constants";

interface SlateCounts {
	totalByType: Record<MetadataType, number>;
	genre: Map<string, number>;
	creator: Map<string, number>;
	collection: Map<string, number>;
}

function emptyCounts(): SlateCounts {
	return {
		totalByType: { movie: 0, tv_show: 0 },
		genre: new Map(),
		creator: new Map(),
		collection: new Map(),
	};
}

function typeBudget(limit: number, share: number): number {
	if (share < 0.3) return 1;
	if (share > 0.7) return limit;

	return Math.max(1, Math.round(limit * share));
}

/** A (candidate, selected) pair's cosine is a pure function of two immutable vectors, so the running maximum is updated once per pair. */
interface SlateState {
	readonly selected: RecommendationScore[];
	readonly selectedSet: Set<RecommendationScore>;
	readonly counts: SlateCounts;
	readonly remaining: readonly RecommendationScore[];
	/**
	 * Running maximum cosine of each remaining candidate to anything selected,
	 * indexed like `remaining`. The MMR rounds only read that maximum, so a pair
	 * is computed once when a title joins the selection instead of being looked
	 * up again (through a string key) in every later round.
	 */
	readonly maxSimilarity: Float64Array;
}

function selectItem(state: SlateState, candidate: RecommendationScore): void {
	state.selected.push(candidate);
	state.selectedSet.add(candidate);
	remember(candidate, state.counts);
}

function incorporateSelection(state: SlateState, candidate: RecommendationScore): void {
	selectItem(state, candidate);

	let index = 0;
	for (const other of state.remaining) {
		if (!state.selectedSet.has(other)) {
			const similarity = cosineSimilarity(other.vector, candidate.vector);
			if (similarity > (state.maxSimilarity[index] ?? 0)) state.maxSimilarity[index] = similarity;
		}
		index += 1;
	}
}

function canSelect(
	candidate: RecommendationScore,
	counts: SlateCounts,
	options: { limit: number; typeShare: Record<MetadataType, number>; enforceTypeBudget: boolean; enforceCaps: boolean },
): boolean {
	const { limit, typeShare } = options;
	if (options.enforceTypeBudget && counts.totalByType[candidate.candidate.type] >= typeBudget(limit, typeShare[candidate.candidate.type])) {
		return false;
	}
	// One franchise or one crew member never fills a row, however short the slate.
	for (const creatorId of candidate.creatorIds) {
		if ((counts.creator.get(creatorId) ?? 0) >= RECOMMENDATION_MAX_ITEMS_PER_CREATOR) return false;
	}
	for (const collectionId of candidate.collectionIds) {
		if ((counts.collection.get(collectionId) ?? 0) >= RECOMMENDATION_MAX_ITEMS_PER_COLLECTION) return false;
	}

	// The genre spread is only enforced when there is a surplus to choose from.
	if (!options.enforceCaps) return true;

	const genreLimit = Math.max(RECOMMENDATION_MIN_ITEMS_PER_GENRE, Math.floor(limit / 3));

	return !(candidate.primaryGenreId && (counts.genre.get(candidate.primaryGenreId) ?? 0) >= genreLimit);
}

function remember(candidate: RecommendationScore, counts: SlateCounts): void {
	counts.totalByType[candidate.candidate.type] += 1;

	if (candidate.primaryGenreId) counts.genre.set(candidate.primaryGenreId, (counts.genre.get(candidate.primaryGenreId) ?? 0) + 1);
	for (const creatorId of candidate.creatorIds) {
		counts.creator.set(creatorId, (counts.creator.get(creatorId) ?? 0) + 1);
	}
	for (const collectionId of candidate.collectionIds) {
		counts.collection.set(collectionId, (counts.collection.get(collectionId) ?? 0) + 1);
	}
}

function bestMmrCandidate(
	state: SlateState,
	options: { limit: number; typeShare: Record<MetadataType, number>; enforceCaps: boolean },
): RecommendationScore | null {
	let best: RecommendationScore | null = null;
	let bestScore = Number.NEGATIVE_INFINITY;
	const selectionOptions = { ...options, enforceTypeBudget: true };

	let index = 0;
	for (const candidate of state.remaining) {
		const diversity = state.maxSimilarity[index] ?? 0;
		index += 1;
		if (state.selectedSet.has(candidate)) continue;
		if (!canSelect(candidate, state.counts, selectionOptions)) continue;

		const mmr = RECOMMENDATION_MMR_LAMBDA * candidate.score - (1 - RECOMMENDATION_MMR_LAMBDA) * diversity;

		if (mmr > bestScore || (mmr === bestScore && best !== null && candidate.candidate.id < best.candidate.id)) {
			best = candidate;
			bestScore = mmr;
		}
	}

	return best;
}

interface SlateOptions {
	minimumItems: number;
	topSeedIds?: readonly string[];
}

interface FillMinimumOptions {
	limit: number;
	typeShare: Record<MetadataType, number>;
	minimumItems: number;
	enforceCaps: boolean;
}

/** One leader per strongest seed bucket, so one taste cannot crowd out the rest. */
function fillSeedBuckets(
	state: SlateState,
	options: { topSeedIds: readonly string[]; limit: number; typeShare: Record<MetadataType, number>; enforceCaps: boolean },
): void {
	const selectionOptions = { ...options, enforceTypeBudget: true };

	for (const seedId of options.topSeedIds) {
		if (state.selected.length >= options.limit) return;

		let best: RecommendationScore | null = null;
		for (const candidate of state.remaining) {
			if (candidate.topSeedId !== seedId || state.selectedSet.has(candidate)) continue;
			if (!canSelect(candidate, state.counts, selectionOptions)) continue;
			if (best === null || candidate.score > best.score) best = candidate;
		}

		if (best) incorporateSelection(state, best);
	}
}

function fillToMinimum(state: SlateState, fallback: readonly RecommendationScore[], options: FillMinimumOptions): void {
	const sorted = fallback.toSorted((left, right) => right.score - left.score);
	const selectionOptions = { ...options, enforceTypeBudget: false };

	for (const candidate of sorted) {
		if (state.selected.length >= options.minimumItems) return;
		if (state.selectedSet.has(candidate)) continue;
		if (!canSelect(candidate, state.counts, selectionOptions)) continue;

		selectItem(state, candidate);
	}
}

/**
 * Greedy MMR rerank with franchise and person caps (always), a genre cap (with a surplus) and a type budget. A
 * short slate is intentional: the caller only backfills to the minimum, never
 * to the requested limit, so an unrelated popular title cannot manufacture
 * relevance.
 */
export function buildRecommendationSlate(
	qualified: readonly RecommendationScore[],
	fallback: readonly RecommendationScore[],
	limit: number,
	typeShare: Record<MetadataType, number>,
	options: SlateOptions,
): RecommendationScore[] {
	const remaining = qualified.toSorted((left, right) => right.score - left.score);
	const state: SlateState = {
		selected: [],
		selectedSet: new Set(),
		counts: emptyCounts(),
		remaining,
		maxSimilarity: new Float64Array(remaining.length),
	};
	const enforceCaps = qualified.length > limit;

	fillSeedBuckets(state, { topSeedIds: options.topSeedIds ?? [], limit, typeShare, enforceCaps });
	while (state.selected.length < limit) {
		const best = bestMmrCandidate(state, { limit, typeShare, enforceCaps });
		if (!best) break;

		incorporateSelection(state, best);
	}

	if (state.selected.length < options.minimumItems) {
		fillToMinimum(state, fallback, { limit, typeShare, minimumItems: options.minimumItems, enforceCaps });
	}

	return state.selected.toSorted((left, right) => right.score - left.score);
}
