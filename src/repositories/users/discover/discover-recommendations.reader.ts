import type { MetadataType } from "@reelvault/sdk/common";
import { and, eq, inArray, sql } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type {
	RecommendationFeatureKind,
	RecommendationFeatureRef,
	RecommendationFeatureRow,
} from "@/utils/recommendation/recommendation-feature.utils";
import { isNotNullish } from "@/utils/types/type.utils";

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
	defaultListAddedAt: Date | null;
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
	defaultListAddedAt: number | null;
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
 * Profiles worth a precomputed Discover view: any watch, rating or default-list
 * entry. Rows with those children are cascade-deleted with the profile, so the
 * result cannot contain ids of profiles that no longer exist.
 */
export async function findProfilesWithDiscoverActivity(): Promise<string[]> {
	const client = databaseFactory.getClient();
	const [watched, rated, listed] = await Promise.all([
		client.selectDistinct({ profileId: schema.watchedHistory.profileId }).from(schema.watchedHistory),
		client.selectDistinct({ profileId: schema.userRatings.profileId }).from(schema.userRatings),
		client
			.selectDistinct({ profileId: schema.playlists.profileId })
			.from(schema.playlistItems)
			.innerJoin(schema.playlists, eq(schema.playlists.id, schema.playlistItems.playlistId))
			.where(eq(schema.playlists.kind, "watchlist")),
	]);

	return [...new Set([...watched, ...rated, ...listed].map((row) => row.profileId))].toSorted();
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
			SELECT ${schema.playlistItems.metadataId}
			FROM ${schema.playlistItems}
			INNER JOIN ${schema.playlists} ON ${schema.playlists.id} = ${schema.playlistItems.playlistId}
			WHERE ${schema.playlists.profileId} = ${profileId} AND ${schema.playlists.kind} = 'watchlist'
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
		default_list_items AS (
			SELECT ${schema.playlistItems.metadataId} AS metadata_id, MAX(${schema.playlistItems.addedAt}) AS added_at
			FROM ${schema.playlistItems}
			INNER JOIN ${schema.playlists} ON ${schema.playlists.id} = ${schema.playlistItems.playlistId}
			WHERE ${schema.playlists.profileId} = ${profileId} AND ${schema.playlists.kind} = 'watchlist'
			GROUP BY ${schema.playlistItems.metadataId}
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
			dl.added_at AS defaultListAddedAt,
			e.total_episodes AS totalEpisodes
		FROM seed_ids s
		INNER JOIN ${schema.metadata} m ON m.id = s.metadata_id
		LEFT JOIN watched w ON w.metadata_id = s.metadata_id
		LEFT JOIN progress p ON p.metadata_id = s.metadata_id
		LEFT JOIN ratings r ON r.metadata_id = s.metadata_id
		LEFT JOIN default_list_items dl ON dl.metadata_id = s.metadata_id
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
		defaultListAddedAt: secondsToDate(row.defaultListAddedAt),
	}));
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
	// Order by the stored canonical rating (`metadata.rating_value`, maintained
	// by the rating writers) instead of re-windowing every rating row: NULLs
	// sort last under DESC, as the old COALESCE(..., 0) put unrated titles last.
	// The winning rating row's votes/max are fetched below for the returned
	// titles only, so scoring still sees the same votes as the old window.
	const rows = client.all<RawCandidateRow>(sql`
		SELECT m.id AS id,
			m.type AS type,
			m.popularity AS popularity,
			m.release_date AS releaseDate,
			m.created_at AS createdAt,
			m.latest_media_created_at AS latestMediaCreatedAt,
			m.rating_value AS ratingValue,
			NULL AS ratingVotes,
			NULL AS maxValue
		FROM ${schema.metadata} m
		WHERE m.latest_media_created_at IS NOT NULL
			AND m.id NOT IN (SELECT value FROM json_each(${excludeJson}))
			${typeFilter}
		ORDER BY m.rating_value DESC, m.popularity DESC, m.latest_media_created_at DESC
		LIMIT ${limit}
	`);

	if (rows.length === 0) return [];

	const idsJson = JSON.stringify(rows.map((row) => row.id));
	const topRatings = new Map(
		client
			.all<{ metadataId: string; value: number; votes: number; maxValue: number; ratingRank: number }>(
				sql`
				SELECT ${schema.metadataRatings.metadataId} AS metadataId,
					${schema.metadataRatings.value} AS value,
					${schema.metadataRatings.votes} AS votes,
					${schema.metadataRatings.maxValue} AS maxValue,
					ROW_NUMBER() OVER (PARTITION BY ${schema.metadataRatings.metadataId} ORDER BY ${schema.metadataRatings.votes} DESC, ${schema.metadataRatings.value} DESC) AS ratingRank
				FROM ${schema.metadataRatings}
				WHERE ${schema.metadataRatings.metadataId} IN (SELECT value FROM json_each(${idsJson}))
			`,
			)
			.filter((row) => row.ratingRank === 1)
			.map((row): [string, { value: number; votes: number; maxValue: number }] => [
				row.metadataId,
				{ value: row.value, votes: row.votes, maxValue: row.maxValue },
			]),
	);

	return rows.map((row) => {
		const top = topRatings.get(row.id);
		if (top === undefined) return toCandidateRow(row);

		return toCandidateRow({ ...row, ratingValue: top.value, ratingVotes: top.votes, maxValue: top.maxValue });
	});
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
