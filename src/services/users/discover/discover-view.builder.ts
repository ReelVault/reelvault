import type { MetadataWithRelation } from "@reelvault/sdk";
import type { DiscoverResponse } from "@reelvault/sdk/common";
import { systemSettingsStore } from "@/config/system-settings.store";
import { metadataRepository } from "@/repositories/catalog/metadata/metadata.repository";
import { withNewContentFields } from "@/repositories/catalog/new-content.mapper";
import { discoverRepository } from "@/repositories/users/discover/discover.repository";
import { findDislikedMetadataIds, findMetadataTitles } from "@/repositories/users/discover/discover-recommendations.reader";
import { buildRecommendationReasons, reasonSeedIds } from "@/services/users/recommendations/recommendation-reasons.builder";
import type { RecommendationScore } from "@/services/users/recommendations/recommendation-score.utils";
import { scoreTrending, TRENDING_CANDIDATE_LIMIT, TRENDING_DAYS } from "@/services/users/recommendations/recommendation-trending.service";
import { toMap } from "@/utils/array/array.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { roundTo } from "@/utils/math/math.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";
import { isNotNullish } from "@/utils/types/type.utils";
import { rankRecommendations, rankTrending } from "./discover-rank.operation";
import { buildRecommendations, buildRecommendationsAsync, type RecommendationPipelineResult } from "./discover-recommendations.service";
import type { DiscoverGlobalData } from "./discover-snapshot.types";

/** Discover builds at most this many recommendations; the view is sliced per request. */
const DISCOVER_RECOMMENDATION_LIMIT = 20;
const DISCOVER_VIEW_LIMIT = 50;

const logger = createLogger("DiscoverViewBuilder");
const safeExecuteContext = { serviceName: "DiscoverViewBuilder", logger };

function emptyRecommendationResult(): RecommendationPipelineResult {
	return {
		seeds: [],
		seedSet: null,
		profile: null,
		candidateCount: 0,
		scored: [],
		qualified: [],
		slate: [],
		slateByType: { movie: [], tv_show: [] },
	};
}

function elapsedMs(startedAt: number): number {
	return roundTo(performance.now() - startedAt, 2);
}

/**
 * The profile-independent half of a Discover view. One refresh loads this once
 * and shares it across every profile instead of repeating the same catalog reads.
 */
export async function loadDiscoverGlobalData(): Promise<DiscoverGlobalData> {
	const startedAt = performance.now();
	const [recentlyAdded, trendingActivity] = await Promise.all([
		metadataRepository.findRecentlyAddedByTypes(["movie", "tv_show"], DISCOVER_VIEW_LIMIT).catch((error: unknown) => {
			logger.warn("Failed to load recently added titles for discover view, falling back to none", { err: error });

			return new Map<"movie" | "tv_show", MetadataWithRelation[]>();
		}),
		discoverRepository.findRecentlyWatchedByOthers(TRENDING_DAYS, TRENDING_CANDIDATE_LIMIT).catch((error: unknown) => {
			logger.warn("Failed to load trending titles for discover view, falling back to none", { err: error });

			return [];
		}),
	]);
	logger.debug("Discover globals loaded", {
		stagesMs: { globals: elapsedMs(startedAt) },
		counts: {
			recentlyAdded: (recentlyAdded.get("movie")?.length ?? 0) + (recentlyAdded.get("tv_show")?.length ?? 0),
			trending: trendingActivity.length,
		},
	});

	return {
		recentlyAddedMovies: recentlyAdded.get("movie") ?? [],
		recentlyAddedShows: recentlyAdded.get("tv_show") ?? [],
		trendingActivity: trendingActivity.map((row) => ({ metadataId: row.metadataId, playCount: row.playCount })),
	};
}

/**
 * Cheap hard-miss fallback: global rows only, no recommendation pipeline. A cold
 * request must never spend seconds in synchronous scoring, so a dirty placeholder
 * is persisted and the full build is left to the worker.
 */
export async function buildDiscoverFallback(profileId: string, globals: DiscoverGlobalData): Promise<DiscoverResponse> {
	const dislikedIds = await findDislikedMetadataIds(profileId).catch((error: unknown) => {
		logger.warn("Failed to load disliked titles for discover fallback, falling back to none", { profileId, err: error });

		return new Set<string>();
	});
	const recentlyAddedAll = [...globals.recentlyAddedMovies, ...globals.recentlyAddedShows];
	const trending = globals.trendingActivity.filter((row) => !(row.metadataId && dislikedIds.has(row.metadataId)));

	const trendingScored = scoreTrending(
		trending,
		recentlyAddedAll,
		DISCOVER_VIEW_LIMIT,
		toMap(recentlyAddedAll, (item) => item.id),
	);
	const rankedTrending = await rankTrending(trendingScored.map((entry) => ({ ...entry, metadataId: entry.item.id })));

	return {
		recentlyAddedMovies: globals.recentlyAddedMovies,
		recentlyAddedShows: globals.recentlyAddedShows,
		recommendations: [],
		recommendedMovies: [],
		recommendedShows: [],
		recommendationReasons: [],
		trending: rankedTrending.map((entry) => entry.item),
	};
}

/** Discover rows come from several readers; the card call-outs must be present on every section. */
function decorateDiscoverRows(rows: MetadataWithRelation[], windowDays: number, nowMs: number): MetadataWithRelation[] {
	return rows.map((row) => {
		const source = row as { createdAt?: Date | string; latestMediaCreatedAt?: Date | string | null };
		const createdAt = source.createdAt instanceof Date ? source.createdAt : new Date(source.createdAt ?? 0);
		const latest = source.latestMediaCreatedAt;
		let latestMediaCreatedAt: Date | null = null;
		if (latest instanceof Date) latestMediaCreatedAt = latest;
		else if (typeof latest === "string") latestMediaCreatedAt = new Date(latest);

		return withNewContentFields(row, { ...row, createdAt, latestMediaCreatedAt }, windowDays, nowMs);
	});
}

/** Builds the full max-size view for one profile. */
export async function buildDiscoverFullView(
	profileId: string,
	globals?: DiscoverGlobalData,
	options: { background?: boolean | undefined; signal?: AbortSignal | undefined } = {},
): Promise<DiscoverResponse> {
	const shared = globals ?? (await loadDiscoverGlobalData());
	let recommendations: Promise<RecommendationPipelineResult>;
	if (options.background) recommendations = buildRecommendationsAsync(profileId, DISCOVER_RECOMMENDATION_LIMIT, { signal: options.signal });
	else
		recommendations = Promise.resolve(
			runSafely(safeExecuteContext, "getRecommendations", () => buildRecommendations(profileId, DISCOVER_RECOMMENDATION_LIMIT)),
		);
	const [recommendationResult, dislikedIds] = await Promise.all([
		recommendations.catch((error: unknown) => {
			logger.warn("Failed to generate recommendations for discover view, falling back to empty list", { profileId, err: error });

			return emptyRecommendationResult();
		}),
		findDislikedMetadataIds(profileId).catch((error: unknown) => {
			logger.warn("Failed to load disliked titles for discover view, falling back to none", { profileId, err: error });

			return new Set<string>();
		}),
	]);

	const { slate, slateByType, profile } = recommendationResult;
	// One operation call per row. The bus is intentionally not re-entered in
	// parallel: a plugin's ranking handlers see each row in isolation.
	const rankSlate = async (entries: RecommendationScore[]): Promise<RecommendationScore[]> =>
		(
			await rankRecommendations(
				entries.map((entry) => ({ item: entry, metadataId: entry.candidate.id, score: entry.score })),
				profileId,
			)
		).map(({ item, score }) => ({ ...item, score }));
	// awaits: sequential — one operation bus at a time; it rejects re-entrant runs.
	const rankedSlate = await rankSlate(slate);
	const rankedMovies = await rankSlate(slateByType.movie);
	const rankedShows = await rankSlate(slateByType.tv_show);
	const servedEntries = [...rankedSlate, ...rankedMovies, ...rankedShows];
	const recommendationIds = [...new Set(servedEntries.map((entry) => entry.candidate.id))];
	const trending = shared.trendingActivity.filter((row) => !(row.metadataId && dislikedIds.has(row.metadataId)));
	const recentlyAddedAll = [...shared.recentlyAddedMovies, ...shared.recentlyAddedShows];

	// One hydration read covers recommendations and trending; neither refetches a
	// title already present in recently added.
	const hydrationStartedAt = performance.now();
	const recentlyAddedMap = toMap(recentlyAddedAll, (metadata) => metadata.id);
	const missingRecommendationIds = recommendationIds.filter((id) => !recentlyAddedMap.has(id));
	const missingTrendingIds = trending
		.map((row) => row.metadataId)
		.filter((id): id is string => isNotNullish(id) && !recentlyAddedMap.has(id));
	const missingIds = [...new Set([...missingRecommendationIds, ...missingTrendingIds])];
	let missingEnriched: MetadataWithRelation[] = [];
	if (missingIds.length > 0) missingEnriched = await metadataRepository.findManyByIdsWithRelations(missingIds);

	const enrichedMap = toMap([...recentlyAddedAll, ...missingEnriched], (metadata) => metadata.id);
	const trendingScored = scoreTrending(trending, recentlyAddedAll, DISCOVER_VIEW_LIMIT, enrichedMap);
	const rankedTrending = await rankTrending(trendingScored.map((entry) => ({ ...entry, metadataId: entry.item.id })));
	const hydrate = (entries: ReadonlyArray<{ candidate: { id: string } }>): MetadataWithRelation[] =>
		entries.map((entry) => enrichedMap.get(entry.candidate.id)).filter((metadata) => isNotNullish(metadata));
	const reasonsById = new Map(
		buildRecommendationReasons(servedEntries, profile, loadSeedTitles(servedEntries)).map((reason) => [reason.metadataId, reason]),
	);
	logger.debug("Discover hydration completed", {
		profileId,
		stagesMs: { hydration: elapsedMs(hydrationStartedAt) },
		counts: { hydrated: missingEnriched.length, served: servedEntries.length },
	});

	const windowDays = systemSettingsStore.get("catalog.newContentWindowDays");
	const nowMs = Date.now();
	const decorate = (rows: MetadataWithRelation[]) => decorateDiscoverRows(rows, windowDays, nowMs);

	return {
		recentlyAddedMovies: decorate(shared.recentlyAddedMovies),
		recentlyAddedShows: decorate(shared.recentlyAddedShows),
		recommendations: decorate(hydrate(rankedSlate)),
		recommendedMovies: decorate(hydrate(rankedMovies)),
		recommendedShows: decorate(hydrate(rankedShows)),
		recommendationReasons: [...reasonsById.values()].filter((reason) => enrichedMap.has(reason.metadataId)),
		trending: decorate(rankedTrending.map((entry) => entry.item)),
	};
}

/** Titles for "Because you watched" reasons; a failed read only drops those reasons to the next kind. */
function loadSeedTitles(entries: Parameters<typeof reasonSeedIds>[0]): Map<string, string> {
	try {
		return findMetadataTitles(reasonSeedIds(entries));
	} catch (error: unknown) {
		logger.warn("Failed to load seed titles for recommendation reasons", { err: error });

		return new Map();
	}
}
