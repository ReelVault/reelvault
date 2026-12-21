import { sql } from "drizzle-orm";

import { HOUR } from "@/config/server/server.constants";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { createLoopYielder } from "@/utils/async/event-loop.utils";
import { detachCatching } from "@/utils/async/promise.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { createLogger } from "@/utils/logging/logger.utils";
import { deferGarbagePurge } from "@/utils/memory/mem.utils";
import { RecommendationDocumentFrequencyBuilder } from "@/utils/recommendation/recommendation-document-frequency.utils";
import type { RecommendationFeatureStats } from "@/utils/recommendation/recommendation-feature.utils";

import { finishRecommendationFeatureStats, finishRecommendationFeatureStatsChunked } from "./recommendation-census-concentration.reader";
import { readCrewRoleWeights, readCrewRoleWeightsChunked } from "./recommendation-census-crew.reader";
import {
	readCastDocumentFrequency,
	readCollectionDocumentFrequency,
	readCrewDocumentFrequency,
	readGenreDocumentFrequency,
	readKeywordDocumentFrequency,
} from "./recommendation-census-document-frequency.reader";
import { CENSUS_SLICE_MS, forEachRowYielding } from "./recommendation-census-rows.reader";
import { recommendationCensusStore } from "./recommendation-census.store";

const censusLog = createLogger("RecommendationFeatureCensus");

/** A census snapshot and the generation item vectors are tagged with. */
export interface RecommendationCensus {
	stats: RecommendationFeatureStats;
	generation: number;
}

/**
 * The feature census changes only when metadata is written, but a write only
 * marks it dirty: the next read serves the cached census and schedules one
 * bounded recompute in the background. The TTL is only a safety net, so a true
 * cold census (e.g. after boot) is the only one built on the request path.
 */
const featureStatsCache = new MemoryCache<RecommendationCensus>({
	ttlMs: HOUR,
	maxSize: 1,
	name: "recommendation.feature-stats",
});

/**
 * Crew job weights describe how the metadata providers name jobs, which barely
 * moves between scans, and reading them scans every crew row. They expire on
 * their own TTL instead of being dropped by every metadata write.
 */
const roleWeightsCache = new MemoryCache<ReadonlyMap<string, number>>({
	ttlMs: HOUR,
	maxSize: 1,
	name: "recommendation.role-weights",
});

let censusGeneration = 0;
let censusDirty = false;
let censusRevision = 0;
let censusRefresh: Promise<void> | null = null;

/** Marks the census stale after a trait-changing write without dropping the cached value. */
export function markRecommendationFeatureCensusDirty(): void {
	censusDirty = true;
	censusRevision += 1;
	recommendationCensusStore.markDirty();
}

/** The in-flight refresh, if any, so a caller can await it without starting one. */
export function peekRecommendationCensusRefresh(): Promise<void> | null {
	return censusRefresh;
}

/** Hard-clears the census and retires the generation its vectors were built with; crew weights stay. */
export function clearRecommendationFeatureCensus(): void {
	featureStatsCache.clear();
	recommendationCensusStore.clear();
	censusDirty = false;
	censusGeneration += 1;
}

/** Hard-clears the census and the crew job weights. */
export function clearRecommendationFeatureStats(): void {
	clearRecommendationFeatureCensus();
	roleWeightsCache.clear();
}

/**
 * Seeds the crew-weights cache from a census snapshot when it has no live
 * entry, and returns the live weights. The snapshot already carries them,
 * so the first request after a restart does not rescan every crew credit.
 * A hard clear drops both caches and the snapshot together, so a cleared
 * census cannot resurrect seeded weights.
 */
function seedRoleWeightsCache(roleWeights: ReadonlyMap<string, number> | undefined): ReadonlyMap<string, number> | null {
	if (roleWeights === undefined) return null;

	const cached = roleWeightsCache.get("roles");
	if (cached !== null) return cached;

	roleWeightsCache.set("roles", roleWeights);

	return roleWeights;
}

/** The live crew weights, or the persisted snapshot's when the cache is cold; null when the catalog must be scanned. */
function cachedOrSeededRoleWeights(): ReadonlyMap<string, number> | null {
	const cached = roleWeightsCache.get("roles");
	if (cached !== null) return cached;

	return seedRoleWeightsCache(recommendationCensusStore.load()?.stats.roleWeights);
}

/** Persists a completed census without putting a second copy in memory. */
function persistCensus(stats: RecommendationFeatureStats): void {
	detachCatching(recommendationCensusStore.save(stats, Date.now()), (error) => {
		censusLog.warn("Failed to persist recommendation census", { err: error });
	});
}

/**
 * Serves the cached census immediately. A dirty cache triggers one single-flight
 * background refresh; a cold cache reads the persisted snapshot first and only
 * builds synchronously when no usable snapshot exists.
 */
export function findRecommendationCensus(): RecommendationCensus {
	const cached = featureStatsCache.get("stats");
	if (cached) {
		if (censusDirty && !censusRefresh) startCensusRefresh();

		return cached;
	}

	const persisted = recommendationCensusStore.load();
	censusGeneration += 1;
	if (persisted) {
		const snapshot: RecommendationCensus = { stats: persisted.stats, generation: censusGeneration };
		featureStatsCache.set("stats", snapshot);
		seedRoleWeightsCache(persisted.stats.roleWeights);
		if (persisted.stale || censusDirty) {
			censusDirty = true;
			startCensusRefresh();
		}

		return snapshot;
	}

	censusDirty = false;
	const stats = readRecommendationFeatureStats();
	const snapshot: RecommendationCensus = { stats, generation: censusGeneration };
	featureStatsCache.set("stats", snapshot);
	persistCensus(stats);

	return snapshot;
}

function startCensusRefresh(): void {
	const refresh = (async () => {
		try {
			// The census branches are long synchronous queries: hop through a one-shot macrotask so they
			// run after in-flight responses flush, not inside the triggering request's await chain.
			// The timer is `.unref()` and fires once, so nothing is left to clear at shutdown.
			await new Promise<void>((resolve) => {
				const hop = setTimeout(() => resolve(), 0);
				hop.unref();
			});
			// One bounded re-check: a write landing during the first pass is picked up by the second.
			for (let pass = 0; pass < 2; pass += 1) {
				const revisionAtStart = censusRevision;
				censusDirty = false;
				const stats = await readRecommendationFeatureStatsAsync();
				censusGeneration += 1;
				featureStatsCache.set("stats", { stats, generation: censusGeneration });
				persistCensus(stats);
				if (censusRevision === revisionAtStart) break;
			}
			// The rebuild transient is garbage now; return its pages to the OS once,
			// deferred off this background path (never on a request path).
			deferGarbagePurge();
		} finally {
			censusRefresh = null;
		}
	})();
	censusRefresh = refresh;
	detachCatching(refresh, (error) => {
		censusLog.warn("Background recommendation feature census refresh failed", { err: error });
	});
}

/** The census stats of the current snapshot; callers that cache derived data should use `findRecommendationCensus`. */
export function findRecommendationFeatureStats(): RecommendationFeatureStats {
	return findRecommendationCensus().stats;
}

/**
 * Weight of every informative crew job (`crewRoleWeight`), shared by Discover
 * and the similar-titles list. A caller inside a transaction reads its own
 * database uncached.
 */
export function findCrewRoleWeights(tx?: DatabaseTransaction): ReadonlyMap<string, number> {
	if (tx) return readCrewRoleWeights(databaseFactory.getClient({ tx }));

	const ready = cachedOrSeededRoleWeights();
	if (ready !== null) return ready;

	const weights = readCrewRoleWeights(databaseFactory.getClient());
	roleWeightsCache.set("roles", weights);

	return weights;
}

/** Chunked cache-aware variant for the background census refresh: a warm or seeded cache returns without scanning; a cold one scans with yields. */
async function findCrewRoleWeightsChunked(): Promise<ReadonlyMap<string, number>> {
	const ready = cachedOrSeededRoleWeights();
	if (ready !== null) return ready;

	const weights = await readCrewRoleWeightsChunked(databaseFactory.getClient());
	roleWeightsCache.set("roles", weights);

	return weights;
}

/**
 * The full feature census in one synchronous pass, for the cold request
 * path. The background refresh uses `readRecommendationFeatureStatsAsync`,
 * which runs the same branch queries and the same per-row steps with yields
 * between and inside them.
 */
function readRecommendationFeatureStats(): RecommendationFeatureStats {
	const client = databaseFactory.getClient();
	const totalTitles = client.get<{ total: number }>(sql`SELECT COUNT(*) AS total FROM ${schema.metadata}`)?.total ?? 0;
	const roleWeights = findCrewRoleWeights();
	const keptJobs = [...roleWeights.keys()];
	const builder = new RecommendationDocumentFrequencyBuilder();
	for (const row of readGenreDocumentFrequency(client)) builder.add("genre", row.id, row.df);
	for (const row of readKeywordDocumentFrequency(client)) builder.add("keyword", row.id, row.df);
	for (const row of readCastDocumentFrequency(client)) builder.add("cast", row.id, row.df);
	for (const row of readCrewDocumentFrequency(client, keptJobs)) builder.add("credit", row.id, row.df);
	for (const row of readCollectionDocumentFrequency(client)) builder.add("collection", row.id, row.df);

	return finishRecommendationFeatureStats(client, { totalTitles, documentFrequency: builder.build(), roleWeights });
}

/**
 * Chunked variant of `readRecommendationFeatureStats` for the background
 * refresh: the same branches and per-row steps, one branch per event-loop
 * turn, with yields inside the long loops.
 */
export async function readRecommendationFeatureStatsAsync(): Promise<RecommendationFeatureStats> {
	const client = databaseFactory.getClient();
	const yieldLoop = createLoopYielder(CENSUS_SLICE_MS, { primitive: "turn" });
	const totalTitles = client.get<{ total: number }>(sql`SELECT COUNT(*) AS total FROM ${schema.metadata}`)?.total ?? 0;

	const roleWeights = await findCrewRoleWeightsChunked();

	const keptJobs = [...roleWeights.keys()];
	const builder = new RecommendationDocumentFrequencyBuilder();

	// awaits: sequential — each document-frequency branch runs separately, in the synchronous census's order, with a yield between branches
	await forEachRowYielding(readGenreDocumentFrequency(client), (row) => builder.add("genre", row.id, row.df));
	await yieldLoop();
	await forEachRowYielding(readKeywordDocumentFrequency(client), (row) => builder.add("keyword", row.id, row.df));
	await yieldLoop();
	await forEachRowYielding(readCastDocumentFrequency(client), (row) => builder.add("cast", row.id, row.df));
	await yieldLoop();
	await forEachRowYielding(readCrewDocumentFrequency(client, keptJobs), (row) => builder.add("credit", row.id, row.df));
	await yieldLoop();
	await forEachRowYielding(readCollectionDocumentFrequency(client), (row) => builder.add("collection", row.id, row.df));

	return finishRecommendationFeatureStatsChunked(client, { totalTitles, documentFrequency: builder.build(), roleWeights });
}
