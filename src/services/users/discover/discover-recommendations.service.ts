import type { MetadataType } from "@reelvault/sdk/common";

import {
	findRecommendationCandidates,
	findRecommendationFallbackCandidates,
	findRecommendationFeatureRows,
	findRecommendationQuality,
	findRecommendationSeedRows,
	type RecommendationCandidateRow,
	type RecommendationSeedRow,
} from "@/repositories/users/discover/discover-recommendations.reader";
import { findRecommendationCensus } from "@/repositories/users/discover/recommendation-census.reader";
import {
	hasGenreFeature,
	type RecommendationCandidate,
	type RecommendationScore,
	recommendationSimilarityScale,
	scoreRecommendationCandidate,
	summarizeRecommendationVector,
} from "@/services/users/recommendations/recommendation-score.utils";
import { buildRecommendationSeeds, type RecommendationSeedSet } from "@/services/users/recommendations/recommendation-seed.builder";
import { buildRecommendationSlate } from "@/services/users/recommendations/recommendation-slate.builder";
import {
	buildRecommendationTasteProfile,
	type RecommendationTasteProfile,
} from "@/services/users/recommendations/recommendation-taste.builder";
import type {
	RecommendationItemVector,
	WeightedRecommendationFeature,
} from "@/services/users/recommendations/recommendation-vector.builder";
import {
	RECOMMENDATION_CANDIDATE_FEATURE_DF_MAX_SHARE,
	RECOMMENDATION_CANDIDATE_LIMIT,
	RECOMMENDATION_COLD_START_TYPE_SHARE,
	RECOMMENDATION_MIN_ITEMS,
	RECOMMENDATION_MIN_SIMILARITY_SCALE,
	RECOMMENDATION_MINORITY_TYPE_SHARE,
	RECOMMENDATION_SLATE_SEED_BUCKETS,
	RECOMMENDATION_TOP_FEATURES,
	RECOMMENDATION_TOP_FEATURES_PER_KIND,
} from "@/services/users/recommendations/recommendation.constants";
import { throwIfAborted } from "@/utils/async/cancellation.utils";
import { createLoopYielder } from "@/utils/async/event-loop.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { clamp, roundTo } from "@/utils/math/math.utils";
import type {
	RecommendationFeatureKind,
	RecommendationFeatureRef,
	RecommendationFeatureStats,
} from "@/utils/recommendation/recommendation-feature.utils";

import {
	createVectorLoader,
	creditRolesOf,
	recommendationItemVectorCache,
	type VectorLoadYieldOptions,
} from "./discover-recommendations-vectors.loader";
import type { RecommendationStages } from "./discover-recommendations.types";

const logger = createLogger("DiscoverRecommendations");

const METADATA_TYPES: readonly MetadataType[] = ["movie", "tv_show"];

/** Genres are broad by nature, so they may cover more of the catalog than other candidate features. */
const GENRE_CANDIDATE_DF_MAX_SHARE = 0.7;

/** A single-type slate spends its whole budget on that type. */
const SINGLE_TYPE_SHARE: Record<MetadataType, number> = { movie: 1, tv_show: 1 };

/** Candidate scores per slice check in the background build; the request path stays synchronous. */
export const RECOMMENDATION_SCORE_YIELD_EVERY = 25;

/** Work between hand-backs while scoring (the retention prune's slice); the 25-candidate slices above are the check cadence. */
const RECOMMENDATION_SCORE_SLICE_MS = 2;

type StageTimings = Record<string, number>;

function stage<T>(timings: StageTimings, name: string, run: () => T): T {
	const startedAt = performance.now();
	const value = run();
	timings[name] = roundTo(performance.now() - startedAt, 2);

	return value;
}

async function stageAsync<T>(timings: StageTimings, name: string, run: () => Promise<T>): Promise<T> {
	const startedAt = performance.now();
	const value = await run();
	timings[name] = roundTo(performance.now() - startedAt, 2);

	return value;
}

const loadVectors = createVectorLoader({ cache: recommendationItemVectorCache, findRows: findRecommendationFeatureRows });

function selectProfileFeatures(profile: RecommendationTasteProfile, stats: RecommendationFeatureStats): RecommendationFeatureRef[] {
	const byKind = new Map<RecommendationFeatureKind, WeightedRecommendationFeature[]>();
	const totalTitles = Math.max(1, stats.totalTitles);

	for (const feature of profile.positiveFeatures) {
		const share = (stats.documentFrequency.get(feature.key) ?? 0) / totalTitles;
		const maximumShare = feature.kind === "genre" ? GENRE_CANDIDATE_DF_MAX_SHARE : RECOMMENDATION_CANDIDATE_FEATURE_DF_MAX_SHARE;
		if (share > maximumShare || feature.idf < 1) continue;

		const group = byKind.get(feature.kind) ?? [];
		group.push(feature);
		byKind.set(feature.kind, group);
	}

	const selected: WeightedRecommendationFeature[] = [];
	// positiveFeatures arrives weight-descending (topRecommendationFeatures), so each
	// kind group is already in that order and needs no re-sort before the per-kind cap.
	for (const group of byKind.values()) {
		selected.push(...group.slice(0, RECOMMENDATION_TOP_FEATURES_PER_KIND));
	}

	selected.sort((left, right) => right.weight - left.weight);
	const limited = selected.slice(0, RECOMMENDATION_TOP_FEATURES);

	if (!limited.some((feature) => feature.kind === "genre")) {
		const genre = profile.positiveFeatures.find((feature) => feature.kind === "genre");
		if (genre) limited.push(genre);
	}

	return limited.map((feature) => ({ kind: feature.kind, id: feature.id }));
}

function coldStartEntry(
	candidate: RecommendationCandidate,
	vector: RecommendationItemVector,
	score: number,
	quality: number,
	freshness: number,
): RecommendationScore {
	const summary = summarizeRecommendationVector(vector);

	return {
		candidate,
		vector,
		score,
		qualifies: true,
		profileSimilarity: 0,
		seedSimilarity: 0,
		maxSeedSimilarity: 0,
		topSeedId: null,
		negativeSimilarity: 0,
		quality,
		freshness,
		era: 0.5,
		typeAffinity: 1,
		specificScore: 0,
		themeCount: 0,
		strongThemeCount: 0,
		bestThemeSpecificity: 0,
		castEvidence: 0,
		sharedGenres: 0,
		primaryGenreId: summary.primaryGenreId,
		primaryGenreLabel: summary.primaryGenreLabel,
		collectionIds: summary.collectionIds,
		creatorIds: summary.creatorIds,
	};
}

/** Fallback candidates per type: the best-rated list is mostly movies in a typical library. */
function fallbackCandidatesByType(
	excludeIds: readonly string[],
	limit: number,
	types: readonly MetadataType[],
): RecommendationCandidateRow[] {
	return types.flatMap((type) => findRecommendationFallbackCandidates({ excludeIds, limit: Math.max(100, limit * 5), type }));
}

function coldStartEntriesFromVectors(
	candidates: readonly RecommendationCandidateRow[],
	vectors: ReadonlyMap<string, RecommendationItemVector>,
): RecommendationScore[] {
	const maximumPopularity = Math.max(1, ...candidates.map((candidate) => candidate.popularity));
	const now = Date.now();
	const entries: RecommendationScore[] = [];

	for (const candidate of candidates) {
		const vector = vectors.get(candidate.id);
		if (!vector) continue;

		const quality = candidate.ratingValue === null ? 0.5 : clamp(candidate.ratingValue / 10, 0, 1);
		let freshness = 0;
		if (candidate.latestMediaCreatedAt !== null) {
			const ageDays = Math.max(0, (now - candidate.latestMediaCreatedAt.getTime()) / 86_400_000);
			freshness = Math.exp(-ageDays / 90);
		}
		const popularity = candidate.popularity / maximumPopularity;
		entries.push(coldStartEntry(candidate, vector, quality * 0.5 + freshness * 0.3 + popularity * 0.2, quality, freshness));
	}

	return entries;
}

/** Well-rated, recently added titles for a profile without usable viewing history. */
function coldStartEntries(
	limit: number,
	excludeIds: readonly string[],
	stats: RecommendationFeatureStats,
	generation: number,
): RecommendationScore[] {
	const candidates = fallbackCandidatesByType(excludeIds, limit, METADATA_TYPES);
	if (candidates.length === 0) return [];

	const vectors = loadVectors(
		candidates.map((candidate) => candidate.id),
		stats,
		generation,
	);

	return coldStartEntriesFromVectors(candidates, vectors);
}

/** Yielding variant of `coldStartEntries`: identical candidates, vectors and entries. */
async function coldStartEntriesAsync(
	limit: number,
	excludeIds: readonly string[],
	stats: RecommendationFeatureStats,
	generation: number,
	options: VectorLoadYieldOptions,
): Promise<RecommendationScore[]> {
	const candidates = fallbackCandidatesByType(excludeIds, limit, METADATA_TYPES);
	if (candidates.length === 0) return [];

	const vectors = await loadVectors.loadAsync(
		candidates.map((candidate) => candidate.id),
		stats,
		generation,
		options,
	);

	return coldStartEntriesFromVectors(candidates, vectors);
}

function scoreCandidates(
	candidates: readonly RecommendationCandidateRow[],
	vectors: ReadonlyMap<string, RecommendationItemVector>,
	profile: RecommendationTasteProfile,
	stats: RecommendationFeatureStats,
	{
		withRatings,
		similarityScale,
		quality: qualityOverride,
	}: { withRatings: boolean; similarityScale: number; quality?: ReadonlyMap<string, { value: number; votes: number }> },
): RecommendationScore[] {
	const ids = candidates.map((candidate) => candidate.id);
	// Fallback rows already carry their best rating; feature-matched rows do not.
	const quality = qualityOverride ?? (withRatings ? new Map<string, { value: number; votes: number }>() : findRecommendationQuality(ids));
	const now = Date.now();
	const profileHasGenre = hasGenreFeature(profile);
	const scored: RecommendationScore[] = [];

	for (const candidate of candidates) {
		const vector = vectors.get(candidate.id);
		if (!vector) continue;

		const rating = quality.get(candidate.id);
		// A row without a census rating is already a valid candidate: copying it
		// only to repeat the same values allocates one object per candidate.
		const enriched: RecommendationCandidate = rating ? { ...candidate, ratingValue: rating.value, ratingVotes: rating.votes } : candidate;
		scored.push(
			scoreRecommendationCandidate(enriched, vector, profile, {
				nowMs: now,
				meanRating: stats.globalMeanRating,
				similarityScale,
				hasGenreFeature: profileHasGenre,
			}),
		);
	}

	return scored;
}

/** A type gets its own row only when the profile watches enough of it or a title of that type earned its place. */
function isRowEligible(type: MetadataType, typeShare: Record<MetadataType, number>): boolean {
	return typeShare[type] >= RECOMMENDATION_MINORITY_TYPE_SHARE;
}

export interface RecommendationPipelineResult {
	seeds: RecommendationSeedRow[];
	seedSet: RecommendationSeedSet | null;
	profile: RecommendationTasteProfile | null;
	candidateCount: number;
	scored: RecommendationScore[];
	qualified: RecommendationScore[];
	/** Movies and shows ranked together, for clients that show one row. */
	slate: RecommendationScore[];
	/** One ranked list per type, for the separate movie and show rows. */
	slateByType: Record<MetadataType, RecommendationScore[]>;
}

function coldStartResult(
	seeds: RecommendationSeedRow[],
	seedSet: RecommendationSeedSet | null,
	entries: RecommendationScore[],
	limit: number,
): RecommendationPipelineResult {
	const typeShare = seedSet?.typeShare ?? RECOMMENDATION_COLD_START_TYPE_SHARE;
	const minimumItems = Math.min(limit, RECOMMENDATION_MIN_ITEMS);
	const slate = buildRecommendationSlate(entries, [], limit, typeShare, { minimumItems });
	const slateByType: Record<MetadataType, RecommendationScore[]> = { movie: [], tv_show: [] };
	for (const type of METADATA_TYPES) {
		if (!isRowEligible(type, typeShare)) continue;

		const typed = entries.filter((entry) => entry.candidate.type === type);
		slateByType[type] = buildRecommendationSlate(typed, [], limit, SINGLE_TYPE_SHARE, { minimumItems });
	}

	return { seeds, seedSet, profile: null, candidateCount: 0, scored: entries, qualified: entries, slate, slateByType };
}

/**
 * Backfill for short slates: non-qualifying scored titles, plus best-rated
 * titles of each type whose row is eligible but has fewer than the minimum.
 * Never fills to the limit, so unrelated popular titles cannot manufacture relevance.
 */
function backfillScores(
	scored: readonly RecommendationScore[],
	qualified: readonly RecommendationScore[],
	profile: RecommendationTasteProfile,
	context: { seedIds: readonly string[]; stats: RecommendationFeatureStats; generation: number; limit: number; similarityScale: number },
): RecommendationScore[] {
	const shortTypes = METADATA_TYPES.filter(
		(type) =>
			isRowEligible(type, profile.typeShare) &&
			qualified.filter((entry) => entry.candidate.type === type).length < RECOMMENDATION_MIN_ITEMS,
	);
	if (shortTypes.length === 0) return [];

	const scoredIds = new Set(scored.map((entry) => entry.candidate.id));
	const extraCandidates = fallbackCandidatesByType(context.seedIds, context.limit, shortTypes).filter(
		(candidate) => !scoredIds.has(candidate.id),
	);
	const extraVectors = loadVectors(
		extraCandidates.map((candidate) => candidate.id),
		context.stats,
		context.generation,
	);
	const extra = scoreCandidates(extraCandidates, extraVectors, profile, context.stats, {
		withRatings: true,
		similarityScale: context.similarityScale,
	});

	return [...scored.filter((entry) => !entry.qualifies), ...extra].filter((entry) => shortTypes.includes(entry.candidate.type));
}

function buildSlates(
	qualified: readonly RecommendationScore[],
	fallback: readonly RecommendationScore[],
	limit: number,
	profile: RecommendationTasteProfile,
): Pick<RecommendationPipelineResult, "slate" | "slateByType"> {
	const topSeedIds = profile.seedVectors.slice(0, RECOMMENDATION_SLATE_SEED_BUCKETS).map((entry) => entry.seed.metadataId);
	const slate = buildRecommendationSlate(qualified, fallback, limit, profile.typeShare, {
		minimumItems: RECOMMENDATION_MIN_ITEMS,
		topSeedIds,
	});
	const slateByType: Record<MetadataType, RecommendationScore[]> = { movie: [], tv_show: [] };

	for (const type of METADATA_TYPES) {
		const typed = qualified.filter((entry) => entry.candidate.type === type);
		const eligible = isRowEligible(type, profile.typeShare);
		slateByType[type] = buildRecommendationSlate(
			typed,
			eligible ? fallback.filter((entry) => entry.candidate.type === type) : [],
			limit,
			SINGLE_TYPE_SHARE,
			{ minimumItems: eligible ? RECOMMENDATION_MIN_ITEMS : 0, topSeedIds },
		);
	}

	return { slate, slateByType };
}

function findProfileCandidates(
	profile: RecommendationTasteProfile,
	stats: RecommendationFeatureStats,
	seedIds: readonly string[],
	smallCatalog: boolean,
): RecommendationCandidateRow[] {
	// Small catalogs are cheap to score exhaustively. The fallback query is
	// only the candidate source; the scorer decides the final order.
	if (smallCatalog) return findRecommendationFallbackCandidates({ excludeIds: seedIds, limit: stats.totalTitles });

	const features = selectProfileFeatures(profile, stats);
	if (features.length === 0) return [];

	return findRecommendationCandidates({
		features,
		excludeIds: seedIds,
		limit: RECOMMENDATION_CANDIDATE_LIMIT,
		creditRoles: creditRolesOf(stats),
	});
}

type ScoringSetup = { kind: "cold"; result: RecommendationPipelineResult } | { kind: "ready"; stages: RecommendationStages };

/** Reads and pure setup shared by the request-path and the yielding background build. */
function prepareRecommendationScoring(profileId: string, limit: number, timings: StageTimings): ScoringSetup {
	const seeds = stage(timings, "seeds", () => findRecommendationSeedRows(profileId));
	const seedIds = seeds.map((seed) => seed.metadataId);
	const { stats, generation } = stage(timings, "census", () => findRecommendationCensus());
	const cold = (seedSet: RecommendationSeedSet | null): ScoringSetup => ({
		kind: "cold",
		result: coldStartResult(
			seeds,
			seedSet,
			stage(timings, "fallback", () => coldStartEntries(limit, seedIds, stats, generation)),
			limit,
		),
	});

	if (seeds.length === 0) return cold(null);

	const seedSet = buildRecommendationSeeds(seeds, Date.now());
	const profile = stage(timings, "taste", () =>
		buildRecommendationTasteProfile(seedSet, loadVectors(seedIds, stats, generation), stats.totalTitles),
	);
	if (!profile) return cold(seedSet);

	const smallCatalog = stats.totalTitles <= RECOMMENDATION_CANDIDATE_LIMIT;
	const candidates = stage(timings, "candidates", () => findProfileCandidates(profile, stats, seedIds, smallCatalog));
	if (candidates.length === 0) return cold(seedSet);

	// One projection per candidate vector serves both the similarity scale and the scorer.
	const candidateVectors = stage(timings, "vectors", () =>
		loadVectors(
			candidates.map((candidate) => candidate.id),
			stats,
			generation,
		),
	);
	// Backfill titles are judged on the same scale as the profile's own candidates.
	const similarityScale = recommendationSimilarityScale(candidateVectors.values(), profile);

	return {
		kind: "ready",
		stages: { seeds, seedSet, profile, stats, generation, candidates, candidateVectors, similarityScale, smallCatalog },
	};
}

/**
 * Yielding twin of `prepareRecommendationScoring`: same reads, same order, same
 * interner sequence — the seed/candidate vector builds and the similarity-scale
 * pass hand the loop back between slices instead of running as one span.
 */
async function prepareRecommendationScoringAsync(
	profileId: string,
	limit: number,
	timings: StageTimings,
	options: { signal?: AbortSignal | undefined },
): Promise<ScoringSetup> {
	const yieldLoop = createLoopYielder(RECOMMENDATION_SCORE_SLICE_MS, { primitive: "turn" });
	const loadOptions: VectorLoadYieldOptions = { signal: options.signal, yieldLoop };
	const seeds = stage(timings, "seeds", () => findRecommendationSeedRows(profileId));
	const seedIds = seeds.map((seed) => seed.metadataId);
	const { stats, generation } = stage(timings, "census", () => findRecommendationCensus());
	const cold = async (seedSet: RecommendationSeedSet | null): Promise<ScoringSetup> => ({
		kind: "cold",
		result: coldStartResult(
			seeds,
			seedSet,
			await stageAsync(timings, "fallback", () => coldStartEntriesAsync(limit, seedIds, stats, generation, loadOptions)),
			limit,
		),
	});

	if (seeds.length === 0) return cold(null);

	const seedSet = buildRecommendationSeeds(seeds, Date.now());
	const profile = await stageAsync(timings, "taste", async () =>
		buildRecommendationTasteProfile(seedSet, await loadVectors.loadAsync(seedIds, stats, generation, loadOptions), stats.totalTitles),
	);
	if (!profile) return cold(seedSet);

	const smallCatalog = stats.totalTitles <= RECOMMENDATION_CANDIDATE_LIMIT;
	const candidates = stage(timings, "candidates", () => findProfileCandidates(profile, stats, seedIds, smallCatalog));
	if (candidates.length === 0) return cold(seedSet);

	// One projection per candidate vector serves both the similarity scale and the scorer.
	const candidateVectors = await stageAsync(timings, "vectors", () =>
		loadVectors.loadAsync(
			candidates.map((candidate) => candidate.id),
			stats,
			generation,
			loadOptions,
		),
	);
	// Backfill titles are judged on the same scale as the profile's own candidates.
	// The scale is a max over the vectors in order; chunking it by slice and taking
	// the chunk maxima (each already floored) yields the identical value.
	const candidateVectorList = [...candidateVectors.values()];
	let similarityScale = RECOMMENDATION_MIN_SIMILARITY_SCALE;
	for (let index = 0; index < candidateVectorList.length; index += RECOMMENDATION_SCORE_YIELD_EVERY) {
		throwIfAborted(options.signal);
		const slice = candidateVectorList.slice(index, index + RECOMMENDATION_SCORE_YIELD_EVERY);
		similarityScale = Math.max(similarityScale, recommendationSimilarityScale(slice, profile));
		const pending = yieldLoop();
		if (pending) await pending;
	}

	return {
		kind: "ready",
		stages: { seeds, seedSet, profile, stats, generation, candidates, candidateVectors, similarityScale, smallCatalog },
	};
}

function finishRecommendationScoring(
	stages: RecommendationStages,
	scored: RecommendationScore[],
	limit: number,
	profileId: string,
	timings: StageTimings,
): RecommendationPipelineResult {
	const { seeds, seedSet, profile, stats, generation, candidates, similarityScale } = stages;
	const qualified = scored.filter((entry) => entry.qualifies).toSorted((left, right) => right.score - left.score);
	const fallback = stage(timings, "backfill", () =>
		backfillScores(scored, qualified, profile, {
			seedIds: seeds.map((seed) => seed.metadataId),
			stats,
			generation,
			limit,
			similarityScale,
		}),
	);
	const { slate, slateByType } = stage(timings, "slate", () => buildSlates(qualified, fallback, limit, profile));

	logger.debug("Recommendation slate built", {
		profileId,
		seeds: profile.seedCount,
		candidates: candidates.length,
		qualified: qualified.length,
		served: { all: slate.length, movie: slateByType.movie.length, tv_show: slateByType.tv_show.length },
		top: slate.slice(0, 5).map((entry) => ({
			id: entry.candidate.id,
			score: Number(entry.score.toFixed(3)),
			genre: entry.primaryGenreLabel,
		})),
		stagesMs: timings,
	});

	return { seeds, seedSet, profile, candidateCount: candidates.length, scored, qualified, slate, slateByType };
}

/** Builds the profile's recommendation slates and keeps the score breakdown for tuning and tests. */
export function buildRecommendations(profileId: string, requestedLimit: number): RecommendationPipelineResult {
	const limit = clamp(requestedLimit, 1, 50);
	const timings: StageTimings = {};
	const setup = prepareRecommendationScoring(profileId, limit, timings);
	if (setup.kind === "cold") return setup.result;

	const { stages } = setup;
	const scored = stage(timings, "scoring", () =>
		scoreCandidates(stages.candidates, stages.candidateVectors, stages.profile, stages.stats, {
			withRatings: stages.smallCatalog,
			similarityScale: stages.similarityScale,
		}),
	);

	return finishRecommendationScoring(stages, scored, limit, profileId, timings);
}

/**
 * Background variant: prepares vectors in slices and scores in 25-candidate
 * slices, handing the loop back once a slice of work is spent, so the
 * in-process worker cannot block unrelated HTTP requests on a large scoring
 * pass. The pure scorer and the slates are identical to the synchronous path.
 */
export async function buildRecommendationsAsync(
	profileId: string,
	requestedLimit: number,
	options: { signal?: AbortSignal | undefined } = {},
): Promise<RecommendationPipelineResult> {
	const limit = clamp(requestedLimit, 1, 50);
	const timings: StageTimings = {};
	const setup = await prepareRecommendationScoringAsync(profileId, limit, timings, options);
	if (setup.kind === "cold") return setup.result;

	const { stages } = setup;
	const { smallCatalog } = stages;
	const scored: RecommendationScore[] = [];
	let quality: ReadonlyMap<string, { value: number; votes: number }>;
	if (smallCatalog) quality = new Map<string, { value: number; votes: number }>();
	else quality = stage(timings, "quality", () => findRecommendationQuality(stages.candidates.map((candidate) => candidate.id)));
	const scoringStartedAt = performance.now();
	const yieldLoop = createLoopYielder(RECOMMENDATION_SCORE_SLICE_MS, { primitive: "turn" });

	for (let index = 0; index < stages.candidates.length; index += RECOMMENDATION_SCORE_YIELD_EVERY) {
		throwIfAborted(options.signal);
		const slice = stages.candidates.slice(index, index + RECOMMENDATION_SCORE_YIELD_EVERY);
		scored.push(
			...scoreCandidates(slice, stages.candidateVectors, stages.profile, stages.stats, {
				withRatings: smallCatalog,
				similarityScale: stages.similarityScale,
				quality,
			}),
		);
		if (index + RECOMMENDATION_SCORE_YIELD_EVERY < stages.candidates.length) await yieldLoop();
	}
	timings.scoring = roundTo(performance.now() - scoringStartedAt, 2);

	return finishRecommendationScoring(stages, scored, limit, profileId, timings);
}
