import type { MetadataType } from "@reelvault/sdk/common";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { HOUR } from "@/config/server/server.constants";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { createLogger } from "@/utils/logger.utils";
import { MemoryCache } from "@/utils/memory.cache";
import { detachCatching } from "@/utils/promise.utils";
import {
	crewRoleWeight,
	keywordGenreConcentration,
	RECOMMENDATION_CREDIT_MIN_ROLE_WEIGHT,
	type RecommendationFeatureKind,
	type RecommendationFeatureRef,
	type RecommendationFeatureRow,
	type RecommendationFeatureStats,
	recommendationFeatureKey,
} from "@/utils/recommendation-feature.utils";
import { isNotNullish } from "@/utils/type.utils";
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
			// The census query is a long synchronous block: hop through a one-shot macrotask so it
			// runs after in-flight responses flush, not inside the triggering request's await chain.
			// The timer is `.unref()` and fires once, so nothing is left to clear at shutdown.
			await new Promise<void>((resolve) => {
				const hop = setTimeout(() => resolve(), 0);
				hop.unref();
			});
			// One bounded re-check: a write landing during the first pass is picked up by the second.
			for (let pass = 0; pass < 2; pass += 1) {
				const revisionAtStart = censusRevision;
				censusDirty = false;
				const stats = readRecommendationFeatureStats();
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

export interface RecommendationSeedRow {
	metadataId: string;
	type: MetadataType;
	status: string | null;
	releaseDate: string;
	watchedEpisodes: number;
	totalEpisodes: number | null;
	watchCount: number;
	lastWatchedAt: number | null;
	completionRatio: number;
	isFullWatch: boolean;
	rating: number | null;
	watchlistAddedAt: Date | null;
}

export interface RecommendationCandidateRow {
	id: string;
	type: MetadataType;
	popularity: number;
	releaseDate: string;
	createdAt: Date | null;
	latestMediaCreatedAt: Date | null;
	ratingValue: number | null;
	ratingVotes: number | null;
	maxValue: number | null;
}

interface RawSeedRow {
	metadataId: string;
	type: MetadataType;
	status: string | null;
	releaseDate: string;
	watchedEpisodes: number;
	totalEpisodes: number | null;
	watchCount: number;
	lastWatchedAt: number | null;
	completionRatio: number;
	isFullWatch: number;
	rating: number | null;
	watchlistAddedAt: number | null;
}

interface RawCandidateRow {
	id: string;
	type: MetadataType;
	popularity: number;
	releaseDate: string;
	createdAt: number | null;
	latestMediaCreatedAt: number | null;
	ratingValue: number | null;
	ratingVotes: number | null;
	maxValue: number | null;
}

/** Provider ratings use different scales; bring every value onto 0–10. */
function normalizedRatingValue(value: number, maxValue: number): number {
	if (maxValue <= 0) return value;

	return (value / maxValue) * 10;
}

function secondsToDate(value: number | null): Date | null {
	return value === null ? null : new Date(value * 1000);
}

function toCandidateRow(row: RawCandidateRow): RecommendationCandidateRow {
	return {
		id: row.id,
		type: row.type,
		popularity: row.popularity,
		releaseDate: row.releaseDate,
		createdAt: secondsToDate(row.createdAt),
		latestMediaCreatedAt: secondsToDate(row.latestMediaCreatedAt),
		ratingValue: row.ratingValue === null || row.maxValue === null ? row.ratingValue : normalizedRatingValue(row.ratingValue, row.maxValue),
		ratingVotes: row.ratingVotes,
		maxValue: row.maxValue,
	};
}

/**
 * Profiles worth a precomputed Discover view: any watch, rating or watchlist
 * entry. Rows with those children are cascade-deleted with the profile, so the
 * result cannot contain ids of profiles that no longer exist.
 */
export async function findProfilesWithDiscoverActivity(): Promise<string[]> {
	const client = databaseFactory.getClient();
	const [watched, rated, watchlisted] = await Promise.all([
		client.selectDistinct({ profileId: schema.watchedHistory.profileId }).from(schema.watchedHistory),
		client.selectDistinct({ profileId: schema.userRatings.profileId }).from(schema.userRatings),
		client.selectDistinct({ profileId: schema.watchlist.profileId }).from(schema.watchlist),
	]);

	return [...new Set([...watched, ...rated, ...watchlisted].map((row) => row.profileId))].toSorted();
}

export function findRecommendationSeedRows(profileId: string): RecommendationSeedRow[] {
	const client = databaseFactory.getClient();
	const rows = client.all<RawSeedRow>(sql`
		WITH seed_ids AS (
			SELECT DISTINCT ${schema.mediaFiles.metadataId} AS metadata_id
			FROM ${schema.watchedHistory}
			INNER JOIN ${schema.mediaFiles} ON ${schema.mediaFiles.id} = ${schema.watchedHistory.mediaFileId}
			WHERE ${schema.watchedHistory.profileId} = ${profileId}
			UNION
			SELECT DISTINCT ${schema.mediaFiles.metadataId}
			FROM ${schema.playbackProgress}
			INNER JOIN ${schema.mediaFiles} ON ${schema.mediaFiles.id} = ${schema.playbackProgress.mediaFileId}
			WHERE ${schema.playbackProgress.profileId} = ${profileId}
			UNION
			SELECT ${schema.watchlist.metadataId}
			FROM ${schema.watchlist}
			WHERE ${schema.watchlist.profileId} = ${profileId}
			UNION
			SELECT ${schema.userRatings.metadataId}
			FROM ${schema.userRatings}
			WHERE ${schema.userRatings.profileId} = ${profileId}
		),
		watched AS (
			SELECT ${schema.mediaFiles.metadataId} AS metadata_id,
				COUNT(*) AS watch_count,
				COUNT(DISTINCT ${schema.mediaFiles.episodeId}) AS watched_episodes,
				MAX(${schema.watchedHistory.watchedAt}) AS last_watched_at,
				MAX(CASE WHEN ${schema.watchedHistory.isFullWatch} THEN 1 ELSE 0 END) AS full_watch
			FROM ${schema.watchedHistory}
			INNER JOIN ${schema.mediaFiles} ON ${schema.mediaFiles.id} = ${schema.watchedHistory.mediaFileId}
			WHERE ${schema.watchedHistory.profileId} = ${profileId}
			GROUP BY ${schema.mediaFiles.metadataId}
		),
		progress AS (
			SELECT ${schema.mediaFiles.metadataId} AS metadata_id,
				MAX(CASE WHEN ${schema.playbackProgress.duration} > 0
					THEN CAST(${schema.playbackProgress.position} AS REAL) / ${schema.playbackProgress.duration}
					ELSE 0 END) AS completion_ratio,
				MAX(${schema.playbackProgress.updatedAt}) AS last_played_at
			FROM ${schema.playbackProgress}
			INNER JOIN ${schema.mediaFiles} ON ${schema.mediaFiles.id} = ${schema.playbackProgress.mediaFileId}
			WHERE ${schema.playbackProgress.profileId} = ${profileId}
			GROUP BY ${schema.mediaFiles.metadataId}
		),
		ratings AS (
			SELECT ${schema.userRatings.metadataId} AS metadata_id, MAX(${schema.userRatings.rating}) AS rating
			FROM ${schema.userRatings}
			WHERE ${schema.userRatings.profileId} = ${profileId}
			GROUP BY ${schema.userRatings.metadataId}
		),
		watchlist_items AS (
			SELECT ${schema.watchlist.metadataId} AS metadata_id, MAX(${schema.watchlist.createdAt}) AS added_at
			FROM ${schema.watchlist}
			WHERE ${schema.watchlist.profileId} = ${profileId}
			GROUP BY ${schema.watchlist.metadataId}
		),
		episode_totals AS (
			SELECT ${schema.seasons.metadataId} AS metadata_id, COUNT(*) AS total_episodes
			FROM ${schema.seasons}
			INNER JOIN ${schema.episodes} ON ${schema.episodes.seasonId} = ${schema.seasons.id}
			WHERE ${schema.episodes.episodeType} = 'regular'
				AND ${schema.seasons.metadataId} IN (SELECT metadata_id FROM seed_ids)
			GROUP BY ${schema.seasons.metadataId}
		)
		SELECT m.id AS metadataId,
			m.type AS type,
			m.status AS status,
			m.release_date AS releaseDate,
			COALESCE(w.watch_count, 0) AS watchCount,
			COALESCE(w.watched_episodes, 0) AS watchedEpisodes,
			COALESCE(w.last_watched_at, p.last_played_at) AS lastWatchedAt,
			COALESCE(p.completion_ratio, 0) AS completionRatio,
			COALESCE(w.full_watch, 0) AS isFullWatch,
			r.rating AS rating,
			wl.added_at AS watchlistAddedAt,
			e.total_episodes AS totalEpisodes
		FROM seed_ids s
		INNER JOIN ${schema.metadata} m ON m.id = s.metadata_id
		LEFT JOIN watched w ON w.metadata_id = s.metadata_id
		LEFT JOIN progress p ON p.metadata_id = s.metadata_id
		LEFT JOIN ratings r ON r.metadata_id = s.metadata_id
		LEFT JOIN watchlist_items wl ON wl.metadata_id = s.metadata_id
		LEFT JOIN episode_totals e ON e.metadata_id = s.metadata_id
	`);

	return rows.map((row) => ({
		metadataId: row.metadataId,
		type: row.type,
		status: row.status,
		releaseDate: row.releaseDate,
		watchedEpisodes: row.watchedEpisodes,
		totalEpisodes: row.totalEpisodes,
		watchCount: row.watchCount,
		lastWatchedAt: row.lastWatchedAt === null ? null : row.lastWatchedAt * 1000,
		completionRatio: row.completionRatio,
		isFullWatch: row.isFullWatch === 1,
		rating: row.rating,
		watchlistAddedAt: secondsToDate(row.watchlistAddedAt),
	}));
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

/** Weight of every crew job worth keeping, computed per title type and kept at its best type. */
function readCrewRoleWeights(client: ReturnType<typeof databaseFactory.getClient>): Map<string, number> {
	const types = new Map(
		client
			.select({ id: schema.metadata.id, type: schema.metadata.type })
			.from(schema.metadata)
			.all()
			.map((row): [string, MetadataType] => [row.id, row.type]),
	);
	// `metadata_crew_job_person_metadata_idx` covers this order, so the credits
	// arrive grouped by job without the temp B-tree a SQL GROUP BY needs on a
	// 477k-row catalog. Within a job, titles are deduplicated in memory.
	const credits = client
		.select({ job: schema.metadataCrew.job, metadataId: schema.metadataCrew.metadataId })
		.from(schema.metadataCrew)
		.orderBy(asc(schema.metadataCrew.job), asc(schema.metadataCrew.personId), asc(schema.metadataCrew.metadataId))
		.all();
	const groups = new Map<string, RoleGroup>();
	const typeTitleIds = new Map<MetadataType, Set<string>>();
	const titles = new Map<string, MetadataType>();
	let job: string | undefined;
	for (const row of credits) {
		const type = types.get(row.metadataId);
		if (type === undefined) continue;

		if (row.job !== job) {
			countJobTitles(job, titles, groups, typeTitleIds);
			titles.clear();
			job = row.job;
		}
		titles.set(row.metadataId, type);

		const key = `${type}\u0000${row.job}`;
		let group = groups.get(key);
		if (group === undefined) {
			group = { type, job: row.job, titles: 0, credits: 0, typeTitles: 0 };
			groups.set(key, group);
		}
		group.credits += 1;
	}
	countJobTitles(job, titles, groups, typeTitleIds);

	const weights = new Map<string, number>();
	for (const group of groups.values()) {
		group.typeTitles = typeTitleIds.get(group.type)?.size ?? 0;
		const weight = crewRoleWeight(group.titles, group.typeTitles, group.credits);
		if (weight < RECOMMENDATION_CREDIT_MIN_ROLE_WEIGHT) continue;

		weights.set(group.job, Math.max(weights.get(group.job) ?? 0, weight));
	}

	return weights;
}

/**
 * Weight of every informative crew job (`crewRoleWeight`), shared by Discover
 * and the similar-titles list. A caller inside a transaction reads its own
 * database uncached.
 */
export function findCrewRoleWeights(tx?: DatabaseTransaction): ReadonlyMap<string, number> {
	if (tx) return readCrewRoleWeights(databaseFactory.getClient({ tx }));

	const cached = roleWeightsCache.get("roles");
	if (cached) return cached;

	const weights = readCrewRoleWeights(databaseFactory.getClient());
	roleWeightsCache.set("roles", weights);

	return weights;
}

function readRecommendationFeatureStats(): RecommendationFeatureStats {
	const client = databaseFactory.getClient();
	const totalTitles = client.get<{ total: number }>(sql`SELECT COUNT(*) AS total FROM ${schema.metadata}`).total;
	const roleWeights = findCrewRoleWeights();
	const rolesJson = JSON.stringify([...roleWeights.keys()]);

	// Genre, keyword and collection junction PKs are (metadata_id, feature_id),
	// so (feature, metadata) is unique and COUNT(*) is the document frequency.
	// Cast's PK includes role, so a person can be billed twice on one title.
	const rows = client.all<RawFeatureStatRow>(sql`
			SELECT 'genre' AS kind, ${schema.metadataGenres.genreId} AS id,
				COUNT(*) AS df
			FROM ${schema.metadataGenres}
			GROUP BY ${schema.metadataGenres.genreId}
			UNION ALL
			SELECT 'keyword' AS kind, ${schema.metadataKeywords.keywordId} AS id,
				COUNT(*) AS df
			FROM ${schema.metadataKeywords}
			GROUP BY ${schema.metadataKeywords.keywordId}
			UNION ALL
			SELECT 'cast' AS kind, ${schema.metadataCast.personId} AS id,
				COUNT(DISTINCT ${schema.metadataCast.metadataId}) AS df
			FROM ${schema.metadataCast}
			GROUP BY ${schema.metadataCast.personId}
			UNION ALL
			-- The crew PK already makes (metadata, person, job) unique, so one
			-- COUNT(DISTINCT metadata_id) per person replaces a DISTINCT over
			-- every matching credit followed by a second GROUP BY temp B-tree.
			SELECT 'credit' AS kind, ${schema.metadataCrew.personId} AS id,
				COUNT(DISTINCT ${schema.metadataCrew.metadataId}) AS df
			FROM ${schema.metadataCrew}
			WHERE ${schema.metadataCrew.job} IN (SELECT value FROM json_each(${rolesJson}))
			GROUP BY ${schema.metadataCrew.personId}
			UNION ALL
			SELECT 'collection' AS kind, ${schema.metadataCollections.collectionId} AS id,
				COUNT(*) AS df
			FROM ${schema.metadataCollections}
			GROUP BY ${schema.metadataCollections.collectionId}
		`);

	const meanRow = client.get<{ mean: number | null }>(sql`
			SELECT AVG(${schema.metadataRatings.value} / ${schema.metadataRatings.maxValue} * 10) AS mean
			FROM ${schema.metadataRatings}
			WHERE ${schema.metadataRatings.votes} > 0 AND ${schema.metadataRatings.maxValue} > 0
		`);
	// The genre junction is small enough to hold in memory. Streaming the larger
	// keyword junction and counting each (keyword, genre) pair in a map avoids the
	// temp B-tree that GROUP BY builds over the 59k joined rows in SQL. Both
	// junction PKs make (keyword, metadata) and (genre, metadata) unique, so a
	// plain increment is the same per pair.
	const genreIdsByMetadata = new Map<string, string[]>();
	for (const row of client
		.select({ metadataId: schema.metadataGenres.metadataId, genreId: schema.metadataGenres.genreId })
		.from(schema.metadataGenres)
		.all()) {
		let ids = genreIdsByMetadata.get(row.metadataId);
		if (ids === undefined) {
			ids = [];
			genreIdsByMetadata.set(row.metadataId, ids);
		}
		ids.push(row.genreId);
	}
	const documentFrequency = new Map<string, number>();
	for (const row of rows) {
		if (row.df <= 0) continue;

		documentFrequency.set(recommendationFeatureKey(row.kind, row.id), row.df);
	}

	const genresByKeyword = new Map<string, Map<string, number>>();
	for (const row of client
		.select({ metadataId: schema.metadataKeywords.metadataId, keywordId: schema.metadataKeywords.keywordId })
		.from(schema.metadataKeywords)
		.all()) {
		const genreIds = genreIdsByMetadata.get(row.metadataId);
		if (genreIds === undefined) continue;

		let counts = genresByKeyword.get(row.keywordId);
		if (!counts) {
			counts = new Map();
			genresByKeyword.set(row.keywordId, counts);
		}
		for (const genreId of genreIds) counts.set(genreId, (counts.get(genreId) ?? 0) + 1);
	}
	const keywordConcentration = new Map<string, number>();
	for (const [keywordId, counts] of genresByKeyword) {
		keywordConcentration.set(recommendationFeatureKey("keyword", keywordId), keywordGenreConcentration(counts));
	}

	return {
		totalTitles,
		documentFrequency,
		globalMeanRating: meanRow.mean ?? 6.5,
		keywordConcentration,
		roleWeights,
	};
}

export function findRecommendationCandidates({
	features,
	excludeIds,
	limit,
	creditRoles,
}: {
	features: readonly RecommendationFeatureRef[];
	excludeIds: readonly string[];
	limit: number;
	/** Crew jobs that count as credits (the census's `roleWeights` keys). */
	creditRoles: readonly string[];
}): RecommendationCandidateRow[] {
	if (features.length === 0) return [];

	const client = databaseFactory.getClient();
	const idsByKind = new Map<RecommendationFeatureKind, string[]>();
	for (const feature of features) {
		const ids = idsByKind.get(feature.kind) ?? [];
		ids.push(feature.id);
		idsByKind.set(feature.kind, ids);
	}

	const branches: Array<ReturnType<typeof sql>> = [];

	const genreIds = idsByKind.get("genre");
	if (genreIds) {
		branches.push(
			sql`SELECT DISTINCT ${schema.metadataGenres.metadataId} AS metadata_id FROM ${schema.metadataGenres} WHERE ${inArray(schema.metadataGenres.genreId, genreIds)}`,
		);
	}
	const keywordIds = idsByKind.get("keyword");
	if (keywordIds) {
		branches.push(
			sql`SELECT DISTINCT ${schema.metadataKeywords.metadataId} AS metadata_id FROM ${schema.metadataKeywords} WHERE ${inArray(schema.metadataKeywords.keywordId, keywordIds)}`,
		);
	}
	const castIds = idsByKind.get("cast");
	if (castIds) {
		branches.push(
			sql`SELECT DISTINCT ${schema.metadataCast.metadataId} AS metadata_id FROM ${schema.metadataCast} WHERE ${inArray(schema.metadataCast.personId, castIds)} AND ${schema.metadataCast.sortOrder} <= 4`,
		);
	}
	const collectionIds = idsByKind.get("collection");
	if (collectionIds) {
		branches.push(
			sql`SELECT DISTINCT ${schema.metadataCollections.metadataId} AS metadata_id FROM ${schema.metadataCollections} WHERE ${inArray(schema.metadataCollections.collectionId, collectionIds)}`,
		);
	}
	const creditIds = idsByKind.get("credit");
	if (creditIds && creditRoles.length > 0) {
		branches.push(
			sql`SELECT DISTINCT ${schema.metadataCrew.metadataId} AS metadata_id FROM ${schema.metadataCrew} WHERE ${inArray(schema.metadataCrew.personId, creditIds)} AND ${inArray(schema.metadataCrew.job, [...creditRoles])}`,
		);
	}

	if (branches.length === 0) return [];

	const excludeJson = JSON.stringify(excludeIds);
	// Count hits per id before touching `metadata`: the join is by primary key,
	// so grouping the junction rows first removes one metadata lookup and one
	// group-by sorter entry per repeated feature match. Both groupings emit ids
	// in ascending order and SQLite's ORDER BY sorter is stable, so the order of
	// rows tied on (hits, popularity, created_at) is unchanged.
	const rows = client.all<RawCandidateRow>(sql`
		WITH hits AS (
			SELECT matches.metadata_id AS metadata_id, COUNT(*) AS hits
			FROM (${sql.join(branches, sql` UNION ALL `)}) AS matches
			GROUP BY matches.metadata_id
		)
		SELECT m.id AS id,
			m.type AS type,
			m.popularity AS popularity,
			m.release_date AS releaseDate,
			m.created_at AS createdAt,
			m.latest_media_created_at AS latestMediaCreatedAt,
			NULL AS ratingValue,
			NULL AS ratingVotes,
			NULL AS maxValue,
			hits.hits AS hits
		FROM hits
		INNER JOIN ${schema.metadata} m ON m.id = hits.metadata_id
		WHERE m.latest_media_created_at IS NOT NULL
			AND m.id NOT IN (SELECT value FROM json_each(${excludeJson}))
		ORDER BY hits.hits DESC, m.popularity DESC, m.created_at DESC
		LIMIT ${limit}
	`);

	return rows.map((row) => toCandidateRow(row));
}

/**
 * Best-rated titles with media, the candidate source for cold start, small
 * catalogs and the short-slate backfill. `type` narrows it to one row of Discover.
 */
export function findRecommendationFallbackCandidates({
	excludeIds,
	limit,
	type,
}: {
	excludeIds: readonly string[];
	limit: number;
	type?: MetadataType;
}): RecommendationCandidateRow[] {
	const client = databaseFactory.getClient();
	const excludeJson = JSON.stringify(excludeIds);
	const typeFilter = type === undefined ? sql.raw("") : sql`AND m.type = ${type}`;
	// The rating window is partitioned by metadata_id, so filtering its rows by
	// the outer title set cannot change rank 1 for any surviving title. The old
	// inner IN scan re-read every title with media on each call for nothing.
	const rows = client.all<RawCandidateRow>(sql`
		SELECT m.id AS id,
			m.type AS type,
			m.popularity AS popularity,
			m.release_date AS releaseDate,
			m.created_at AS createdAt,
			m.latest_media_created_at AS latestMediaCreatedAt,
			r.value AS ratingValue,
			r.votes AS ratingVotes,
			r.maxValue AS maxValue
		FROM ${schema.metadata} m
		LEFT JOIN (
			SELECT metadata_id, value, votes, ${schema.metadataRatings.maxValue} AS maxValue,
				ROW_NUMBER() OVER (PARTITION BY metadata_id ORDER BY votes DESC, value DESC) AS rating_rank
			FROM ${schema.metadataRatings}
		) r ON r.metadata_id = m.id AND r.rating_rank = 1
		WHERE m.latest_media_created_at IS NOT NULL
			AND m.id NOT IN (SELECT value FROM json_each(${excludeJson}))
			${typeFilter}
		ORDER BY COALESCE(r.value / NULLIF(r.maxValue, 0) * 10, 0) DESC, m.popularity DESC, m.latest_media_created_at DESC
		LIMIT ${limit}
	`);

	return rows.map((row) => toCandidateRow(row));
}

export function findRecommendationFeatureRows(metadataIds: readonly string[], creditRoles: readonly string[]): RecommendationFeatureRow[] {
	if (metadataIds.length === 0) return [];

	const client = databaseFactory.getClient();
	const idsJson = JSON.stringify(metadataIds);
	const rolesJson = JSON.stringify(creditRoles);
	const rows = client.all<RecommendationFeatureRow>(sql`
		SELECT DISTINCT ${schema.metadataGenres.metadataId} AS metadataId,
			'genre' AS kind,
			${schema.metadataGenres.genreId} AS id,
			${schema.genres.name} AS label,
			NULL AS role
		FROM ${schema.metadataGenres}
		INNER JOIN ${schema.genres} ON ${schema.genres.id} = ${schema.metadataGenres.genreId}
		WHERE ${schema.metadataGenres.metadataId} IN (SELECT value FROM json_each(${idsJson}))
		UNION ALL
		SELECT DISTINCT ${schema.metadataKeywords.metadataId},
			'keyword' AS kind,
			${schema.metadataKeywords.keywordId},
			${schema.keywords.name},
			NULL
		FROM ${schema.metadataKeywords}
		INNER JOIN ${schema.keywords} ON ${schema.keywords.id} = ${schema.metadataKeywords.keywordId}
		WHERE ${schema.metadataKeywords.metadataId} IN (SELECT value FROM json_each(${idsJson}))
		UNION ALL
		SELECT DISTINCT ${schema.metadataCast.metadataId},
			'cast' AS kind,
			${schema.metadataCast.personId},
			${schema.people.name},
			NULL
		FROM ${schema.metadataCast}
		INNER JOIN ${schema.people} ON ${schema.people.id} = ${schema.metadataCast.personId}
		WHERE ${schema.metadataCast.metadataId} IN (SELECT value FROM json_each(${idsJson}))
			AND ${schema.metadataCast.sortOrder} <= 4
		UNION ALL
		SELECT ${schema.metadataCrew.metadataId},
			'credit' AS kind,
			${schema.metadataCrew.personId},
			${schema.people.name},
			${schema.metadataCrew.job}
		FROM ${schema.metadataCrew}
		INNER JOIN ${schema.people} ON ${schema.people.id} = ${schema.metadataCrew.personId}
		WHERE ${schema.metadataCrew.metadataId} IN (SELECT value FROM json_each(${idsJson}))
			AND ${schema.metadataCrew.job} IN (SELECT value FROM json_each(${rolesJson}))
		UNION ALL
		SELECT DISTINCT ${schema.metadataCollections.metadataId},
			'collection' AS kind,
			${schema.metadataCollections.collectionId},
			${schema.collections.name},
			NULL
		FROM ${schema.metadataCollections}
		INNER JOIN ${schema.collections} ON ${schema.collections.id} = ${schema.metadataCollections.collectionId}
		WHERE ${schema.metadataCollections.metadataId} IN (SELECT value FROM json_each(${idsJson}))
	`);

	return rows.filter((row): row is RecommendationFeatureRow => isNotNullish(row.metadataId) && isNotNullish(row.id));
}

export function findRecommendationQuality(metadataIds: readonly string[]): Map<string, { value: number; votes: number }> {
	if (metadataIds.length === 0) return new Map();

	const client = databaseFactory.getClient();
	const idsJson = JSON.stringify(metadataIds);
	const rows = client.all<{ metadataId: string; value: number; votes: number; maxValue: number }>(sql`
		SELECT ${schema.metadataRatings.metadataId} AS metadataId,
			${schema.metadataRatings.value} AS value,
			${schema.metadataRatings.votes} AS votes,
			${schema.metadataRatings.maxValue} AS maxValue
		FROM ${schema.metadataRatings}
		WHERE ${schema.metadataRatings.metadataId} IN (SELECT value FROM json_each(${idsJson}))
			AND ${schema.metadataRatings.votes} > 0
		ORDER BY ${schema.metadataRatings.metadataId}, ${schema.metadataRatings.votes} DESC
	`);
	const quality = new Map<string, { value: number; votes: number }>();
	for (const row of rows) {
		if (quality.has(row.metadataId)) continue;

		quality.set(row.metadataId, {
			value: normalizedRatingValue(row.value, row.maxValue),
			votes: row.votes,
		});
	}

	return quality;
}

/** Titles of the seeds a "Because you watched" reason names. */
export function findMetadataTitles(metadataIds: readonly string[]): Map<string, string> {
	if (metadataIds.length === 0) return new Map();

	const rows = databaseFactory
		.getClient()
		.select({ id: schema.metadata.id, title: schema.metadata.title })
		.from(schema.metadata)
		.where(inArray(schema.metadata.id, [...metadataIds]))
		.all();

	return new Map(rows.map((row) => [row.id, row.title]));
}

export async function findDislikedMetadataIds(profileId: string): Promise<Set<string>> {
	const client = databaseFactory.getClient();
	const rows = await client
		.select({ metadataId: schema.userRatings.metadataId })
		.from(schema.userRatings)
		.where(and(eq(schema.userRatings.profileId, profileId), eq(schema.userRatings.rating, 0)));

	return new Set(rows.map((row) => row.metadataId));
}
