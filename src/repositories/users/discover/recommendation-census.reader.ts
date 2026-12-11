import type { MetadataType } from "@reelvault/sdk/common";
import { asc, sql } from "drizzle-orm";
import { HOUR } from "@/config/server/server.constants";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { detachCatching } from "@/utils/async/promise.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { createLogger } from "@/utils/logging/logger.utils";
import {
	crewRoleWeight,
	keywordGenreConcentration,
	RECOMMENDATION_CREDIT_MIN_ROLE_WEIGHT,
	type RecommendationFeatureKind,
	type RecommendationFeatureStats,
	recommendationFeatureKey,
} from "@/utils/recommendation/recommendation-feature.utils";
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

/** Rows a chunked census pass handles between `await Bun.sleep(0)` yields, so a large catalog cannot hold the event loop. */
const CENSUS_YIELD_EVERY = 5_000;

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
		} finally {
			censusRefresh = null;
		}
	})();
	censusRefresh = refresh;
	detachCatching(refresh, (error) => {
		censusLog.warn("Background recommendation feature census refresh failed", { err: error });
	});
}

interface RawFeatureStatRow {
	kind: RecommendationFeatureKind;
	id: string;
	df: number;
}

/** The census stats of the current snapshot; callers that cache derived data should use `findRecommendationCensus`. */
export function findRecommendationFeatureStats(): RecommendationFeatureStats {
	return findRecommendationCensus().stats;
}

interface RoleGroup {
	type: MetadataType;
	job: string;
	titles: number;
	credits: number;
	typeTitles: number;
}

/** Counts each title of the current job once, both per job and per title type. */
function countJobTitles(
	job: string | undefined,
	titles: ReadonlyMap<string, MetadataType>,
	groups: Map<string, RoleGroup>,
	typeTitleIds: Map<MetadataType, Set<string>>,
): void {
	if (job === undefined) return;

	for (const [metadataId, type] of titles) {
		let ids = typeTitleIds.get(type);
		if (ids === undefined) {
			ids = new Set();
			typeTitleIds.set(type, ids);
		}
		ids.add(metadataId);

		const group = groups.get(`${type}\u0000${job}`);
		if (group !== undefined) group.titles += 1;
	}
}

/** Runs `step` over every row, yielding to the event loop every `CENSUS_YIELD_EVERY` rows so a long census pass cannot starve requests. */
async function forEachRowYielding<T>(rows: readonly T[], step: (row: T) => void): Promise<void> {
	let processed = 0;
	for (const row of rows) {
		step(row);
		processed += 1;
		if (processed % CENSUS_YIELD_EVERY === 0 && processed < rows.length) await Bun.sleep(0);
	}
}

type RecommendationClient = ReturnType<typeof databaseFactory.getClient>;

interface CrewCreditRow {
	job: string;
	metadataId: string;
}

interface CrewRoleWeightAccumulator {
	titlesById: ReadonlyMap<string, MetadataType>;
	groups: Map<string, RoleGroup>;
	typeTitleIds: Map<MetadataType, Set<string>>;
	titles: Map<string, MetadataType>;
	job: string | undefined;
}

function createCrewRoleWeightAccumulator(titlesById: ReadonlyMap<string, MetadataType>): CrewRoleWeightAccumulator {
	return { titlesById, groups: new Map(), typeTitleIds: new Map(), titles: new Map(), job: undefined };
}

/**
 * Folds one crew credit into the running per-job counts. Credits arrive
 * grouped by job, so a job change closes the previous job's titles.
 */
function addCrewCreditRow(accumulator: CrewRoleWeightAccumulator, row: CrewCreditRow): void {
	const type = accumulator.titlesById.get(row.metadataId);
	if (type === undefined) return;

	if (row.job !== accumulator.job) {
		countJobTitles(accumulator.job, accumulator.titles, accumulator.groups, accumulator.typeTitleIds);
		accumulator.titles.clear();
		accumulator.job = row.job;
	}
	accumulator.titles.set(row.metadataId, type);

	const key = `${type}\u0000${row.job}`;
	let group = accumulator.groups.get(key);
	if (group === undefined) {
		group = { type, job: row.job, titles: 0, credits: 0, typeTitles: 0 };
		accumulator.groups.set(key, group);
	}
	group.credits += 1;
}

/** Turns the accumulated counts into the kept job weights, each job at its best title type. */
function finishCrewRoleWeights(accumulator: CrewRoleWeightAccumulator): Map<string, number> {
	countJobTitles(accumulator.job, accumulator.titles, accumulator.groups, accumulator.typeTitleIds);

	const weights = new Map<string, number>();
	for (const group of accumulator.groups.values()) {
		group.typeTitles = accumulator.typeTitleIds.get(group.type)?.size ?? 0;
		const weight = crewRoleWeight(group.titles, group.typeTitles, group.credits);
		if (weight < RECOMMENDATION_CREDIT_MIN_ROLE_WEIGHT) continue;

		weights.set(group.job, Math.max(weights.get(group.job) ?? 0, weight));
	}

	return weights;
}

function readTitleTypes(client: RecommendationClient): Map<string, MetadataType> {
	return new Map(
		client
			.select({ id: schema.metadata.id, type: schema.metadata.type })
			.from(schema.metadata)
			.all()
			.map((row): [string, MetadataType] => [row.id, row.type]),
	);
}

function readCrewCredits(client: RecommendationClient): CrewCreditRow[] {
	// `metadata_crew_job_person_metadata_idx` covers this order, so the credits
	// arrive grouped by job without the temp B-tree a SQL GROUP BY needs on a
	// 477k-row catalog. Within a job, titles are deduplicated in memory.
	return client
		.select({ job: schema.metadataCrew.job, metadataId: schema.metadataCrew.metadataId })
		.from(schema.metadataCrew)
		.orderBy(asc(schema.metadataCrew.job), asc(schema.metadataCrew.personId), asc(schema.metadataCrew.metadataId))
		.all();
}

/** Weight of every crew job worth keeping, computed per title type and kept at its best type. */
function readCrewRoleWeights(client: RecommendationClient): Map<string, number> {
	const accumulator = createCrewRoleWeightAccumulator(readTitleTypes(client));
	for (const row of readCrewCredits(client)) addCrewCreditRow(accumulator, row);

	return finishCrewRoleWeights(accumulator);
}

/** Chunked variant of `readCrewRoleWeights` for the background census refresh: the same accumulator, with yields inside the credit loop. */
async function readCrewRoleWeightsChunked(client: RecommendationClient): Promise<Map<string, number>> {
	const accumulator = createCrewRoleWeightAccumulator(readTitleTypes(client));
	await Bun.sleep(0);
	const credits = readCrewCredits(client);
	await forEachRowYielding(credits, (row) => addCrewCreditRow(accumulator, row));

	return finishCrewRoleWeights(accumulator);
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

/** Folds one document-frequency row into the census map. Shared by the synchronous and chunked censuses. */
function addDocumentFrequencyRow(documentFrequency: Map<string, number>, row: RawFeatureStatRow): void {
	if (row.df <= 0) return;

	documentFrequency.set(recommendationFeatureKey(row.kind, row.id), row.df);
}

// Genre, keyword and collection junction PKs are (metadata_id, feature_id),
// so (feature, metadata) is unique and COUNT(*) is the document frequency.
// Cast's PK includes role, so a person can be billed twice on one title.
// Each branch is its own query so the chunked refresh can run (and yield
// between) them one at a time; the synchronous census runs the same queries
// in the same order.
function readGenreDocumentFrequency(client: RecommendationClient): RawFeatureStatRow[] {
	return client.all<RawFeatureStatRow>(sql`
		SELECT 'genre' AS kind, ${schema.metadataGenres.genreId} AS id,
			COUNT(*) AS df
		FROM ${schema.metadataGenres}
		GROUP BY ${schema.metadataGenres.genreId}
	`);
}

function readKeywordDocumentFrequency(client: RecommendationClient): RawFeatureStatRow[] {
	return client.all<RawFeatureStatRow>(sql`
		SELECT 'keyword' AS kind, ${schema.metadataKeywords.keywordId} AS id,
			COUNT(*) AS df
		FROM ${schema.metadataKeywords}
		GROUP BY ${schema.metadataKeywords.keywordId}
	`);
}

function readCastDocumentFrequency(client: RecommendationClient): RawFeatureStatRow[] {
	return client.all<RawFeatureStatRow>(sql`
		SELECT 'cast' AS kind, ${schema.metadataCast.personId} AS id,
			COUNT(DISTINCT ${schema.metadataCast.metadataId}) AS df
		FROM ${schema.metadataCast}
		GROUP BY ${schema.metadataCast.personId}
	`);
}

function readCrewDocumentFrequency(client: RecommendationClient, rolesJson: string): RawFeatureStatRow[] {
	// The crew PK already makes (metadata, person, job) unique, so one
	// COUNT(DISTINCT metadata_id) per person replaces a DISTINCT over
	// every matching credit followed by a second GROUP BY temp B-tree.
	return client.all<RawFeatureStatRow>(sql`
		SELECT 'credit' AS kind, ${schema.metadataCrew.personId} AS id,
			COUNT(DISTINCT ${schema.metadataCrew.metadataId}) AS df
		FROM ${schema.metadataCrew}
		WHERE ${schema.metadataCrew.job} IN (SELECT value FROM json_each(${rolesJson}))
		GROUP BY ${schema.metadataCrew.personId}
	`);
}

function readCollectionDocumentFrequency(client: RecommendationClient): RawFeatureStatRow[] {
	return client.all<RawFeatureStatRow>(sql`
		SELECT 'collection' AS kind, ${schema.metadataCollections.collectionId} AS id,
			COUNT(*) AS df
		FROM ${schema.metadataCollections}
		GROUP BY ${schema.metadataCollections.collectionId}
	`);
}

function readGlobalMeanRating(client: RecommendationClient): number {
	const meanRow = client.get<{ mean: number | null }>(sql`
		SELECT AVG(${schema.metadataRatings.value} / ${schema.metadataRatings.maxValue} * 10) AS mean
		FROM ${schema.metadataRatings}
		WHERE ${schema.metadataRatings.votes} > 0 AND ${schema.metadataRatings.maxValue} > 0
	`);

	return meanRow?.mean ?? 6.5;
}

interface MetadataGenreRow {
	metadataId: string;
	genreId: string;
}

interface MetadataKeywordRow {
	metadataId: string;
	keywordId: string;
}

function readMetadataGenreRows(client: RecommendationClient): MetadataGenreRow[] {
	return client
		.select({ metadataId: schema.metadataGenres.metadataId, genreId: schema.metadataGenres.genreId })
		.from(schema.metadataGenres)
		.all();
}

function readMetadataKeywordRows(client: RecommendationClient): MetadataKeywordRow[] {
	return client
		.select({ metadataId: schema.metadataKeywords.metadataId, keywordId: schema.metadataKeywords.keywordId })
		.from(schema.metadataKeywords)
		.all();
}

/** Folds one genre junction row into the per-title genre lists. Shared by both censuses. */
function addMetadataGenreRow(genreIdsByMetadata: Map<string, string[]>, row: MetadataGenreRow): void {
	let ids = genreIdsByMetadata.get(row.metadataId);
	if (ids === undefined) {
		ids = [];
		genreIdsByMetadata.set(row.metadataId, ids);
	}
	ids.push(row.genreId);
}

/** Folds one keyword junction row into the per-keyword genre counts. Shared by both censuses. */
function addMetadataKeywordRow(
	genresByKeyword: Map<string, Map<string, number>>,
	genreIdsByMetadata: ReadonlyMap<string, readonly string[]>,
	row: MetadataKeywordRow,
): void {
	const genreIds = genreIdsByMetadata.get(row.metadataId);
	if (genreIds === undefined) return;

	let counts = genresByKeyword.get(row.keywordId);
	if (counts === undefined) {
		counts = new Map();
		genresByKeyword.set(row.keywordId, counts);
	}
	for (const genreId of genreIds) counts.set(genreId, (counts.get(genreId) ?? 0) + 1);
}

function addKeywordConcentration(keywordConcentration: Map<string, number>, keywordId: string, counts: ReadonlyMap<string, number>): void {
	keywordConcentration.set(recommendationFeatureKey("keyword", keywordId), keywordGenreConcentration(counts));
}

interface CensusParts {
	totalTitles: number;
	documentFrequency: Map<string, number>;
	roleWeights: ReadonlyMap<string, number>;
}

function finishRecommendationFeatureStats(client: RecommendationClient, parts: CensusParts): RecommendationFeatureStats {
	// The genre junction is small enough to hold in memory. Streaming the larger
	// keyword junction and counting each (keyword, genre) pair in a map avoids the
	// temp B-tree that GROUP BY builds over the 59k joined rows in SQL. Both
	// junction PKs make (keyword, metadata) and (genre, metadata) unique, so a
	// plain increment is the same per pair.
	const genreIdsByMetadata = new Map<string, string[]>();
	for (const row of readMetadataGenreRows(client)) addMetadataGenreRow(genreIdsByMetadata, row);

	const genresByKeyword = new Map<string, Map<string, number>>();
	for (const row of readMetadataKeywordRows(client)) addMetadataKeywordRow(genresByKeyword, genreIdsByMetadata, row);

	const keywordConcentration = new Map<string, number>();
	for (const [keywordId, counts] of genresByKeyword) addKeywordConcentration(keywordConcentration, keywordId, counts);

	return {
		totalTitles: parts.totalTitles,
		documentFrequency: parts.documentFrequency,
		globalMeanRating: readGlobalMeanRating(client),
		keywordConcentration,
		roleWeights: parts.roleWeights,
	};
}

async function finishRecommendationFeatureStatsChunked(
	client: RecommendationClient,
	parts: CensusParts,
): Promise<RecommendationFeatureStats> {
	const globalMeanRating = readGlobalMeanRating(client);

	await Bun.sleep(0);
	const genreIdsByMetadata = new Map<string, string[]>();
	// awaits: sequential — the genre branch finishes before the keyword branch reads the genre lists it built
	await forEachRowYielding(readMetadataGenreRows(client), (row) => addMetadataGenreRow(genreIdsByMetadata, row));

	await Bun.sleep(0);
	const genresByKeyword = new Map<string, Map<string, number>>();
	await forEachRowYielding(readMetadataKeywordRows(client), (row) => addMetadataKeywordRow(genresByKeyword, genreIdsByMetadata, row));

	const keywordConcentration = new Map<string, number>();
	await forEachRowYielding([...genresByKeyword], ([keywordId, counts]) => addKeywordConcentration(keywordConcentration, keywordId, counts));

	return {
		totalTitles: parts.totalTitles,
		documentFrequency: parts.documentFrequency,
		globalMeanRating,
		keywordConcentration,
		roleWeights: parts.roleWeights,
	};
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
	const rolesJson = JSON.stringify([...roleWeights.keys()]);
	const documentFrequency = new Map<string, number>();
	for (const row of readGenreDocumentFrequency(client)) addDocumentFrequencyRow(documentFrequency, row);
	for (const row of readKeywordDocumentFrequency(client)) addDocumentFrequencyRow(documentFrequency, row);
	for (const row of readCastDocumentFrequency(client)) addDocumentFrequencyRow(documentFrequency, row);
	for (const row of readCrewDocumentFrequency(client, rolesJson)) addDocumentFrequencyRow(documentFrequency, row);
	for (const row of readCollectionDocumentFrequency(client)) addDocumentFrequencyRow(documentFrequency, row);

	return finishRecommendationFeatureStats(client, { totalTitles, documentFrequency, roleWeights });
}

/**
 * Chunked variant of `readRecommendationFeatureStats` for the background
 * refresh: the same branches and per-row steps, one branch per event-loop
 * turn, with yields inside the long loops.
 */
export async function readRecommendationFeatureStatsAsync(): Promise<RecommendationFeatureStats> {
	const client = databaseFactory.getClient();
	const totalTitles = client.get<{ total: number }>(sql`SELECT COUNT(*) AS total FROM ${schema.metadata}`)?.total ?? 0;

	// awaits: sequential — the crew-weights branch finishes before the credit frequencies are filtered by its jobs
	await Bun.sleep(0);
	const roleWeights = await findCrewRoleWeightsChunked();

	const rolesJson = JSON.stringify([...roleWeights.keys()]);
	const documentFrequency = new Map<string, number>();

	// awaits: sequential — each document-frequency branch runs separately, in the synchronous census's order, with a yield between branches
	await forEachRowYielding(readGenreDocumentFrequency(client), (row) => addDocumentFrequencyRow(documentFrequency, row));
	await Bun.sleep(0);
	await forEachRowYielding(readKeywordDocumentFrequency(client), (row) => addDocumentFrequencyRow(documentFrequency, row));
	await Bun.sleep(0);
	await forEachRowYielding(readCastDocumentFrequency(client), (row) => addDocumentFrequencyRow(documentFrequency, row));
	await Bun.sleep(0);
	await forEachRowYielding(readCrewDocumentFrequency(client, rolesJson), (row) => addDocumentFrequencyRow(documentFrequency, row));
	await Bun.sleep(0);
	await forEachRowYielding(readCollectionDocumentFrequency(client), (row) => addDocumentFrequencyRow(documentFrequency, row));

	await Bun.sleep(0);

	return finishRecommendationFeatureStatsChunked(client, { totalTitles, documentFrequency, roleWeights });
}
