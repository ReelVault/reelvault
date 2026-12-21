import { and, desc, eq, gte, type SQL, sql } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";

/** One profile-owned play, with the catalog ids a plugin needs to recommend around it. */
export interface PluginHistoryRow {
	historyId: string;
	profileId: string;
	mediaFileId: string;
	metadataId: string;
	watchedAt: Date;
	position: number | null;
	duration: number | null;
	completed: boolean;
	episodeId: string | null;
	seasonId: string | null;
}

export interface PluginHistoryReadParams {
	profileId: string;
	limit: number;
	offset: number;
	since?: Date | undefined;
}

/** The profile predicate is always present; a caller can never widen this read. */
function profileConditions(profileId: string, since: Date | undefined): SQL[] {
	const conditions: SQL[] = [eq(schema.watchedHistory.profileId, profileId)];
	if (since) conditions.push(gte(schema.watchedHistory.watchedAt, since));

	return conditions;
}

/** One bounded page of plays, newest first, riding the (profile, watchedAt, id) index. */
export async function findPluginHistoryPage({ profileId, limit, offset, since }: PluginHistoryReadParams): Promise<PluginHistoryRow[]> {
	return await databaseFactory
		.getClient()
		.select({
			historyId: schema.watchedHistory.id,
			profileId: schema.watchedHistory.profileId,
			mediaFileId: schema.watchedHistory.mediaFileId,
			metadataId: schema.mediaFiles.metadataId,
			watchedAt: schema.watchedHistory.watchedAt,
			position: schema.watchedHistory.durationWatched,
			duration: schema.mediaFiles.duration,
			completed: schema.watchedHistory.isFullWatch,
			episodeId: schema.mediaFiles.episodeId,
			seasonId: schema.episodes.seasonId,
		})
		.from(schema.watchedHistory)
		.innerJoin(schema.mediaFiles, eq(schema.mediaFiles.id, schema.watchedHistory.mediaFileId))
		.leftJoin(schema.episodes, eq(schema.episodes.id, schema.mediaFiles.episodeId))
		.where(and(...profileConditions(profileId, since)))
		.orderBy(desc(schema.watchedHistory.watchedAt), desc(schema.watchedHistory.id))
		.limit(limit)
		.offset(offset);
}

/**
 * The plugin history summary in one statement: the profile's rows feed the
 * totals and both top lists, which used to be three separate reads. Raw SQL
 * because the query builder cannot express the tagged union of three
 * aggregates; every identifier comes from the schema and the final order keeps
 * each list's order (count descending, title id / genre name ascending).
 * A MATERIALIZED CTE was measured slower (it loses the index plans), so the
 * CTE stays inlinable: the saving is the two fewer statements, not a shared scan.
 */
export async function findPluginHistoryStats(
	profileId: string,
	limit: number,
	since?: Date,
): Promise<{
	totalWatchTime: number;
	completedCount: number;
	topMetadataIds: Array<{ metadataId: string; count: number }>;
	topGenres: Array<{ genre: string; count: number }>;
}> {
	const rows = await databaseFactory
		.getClient()
		.select({
			// The bun-sqlite driver runs every statement with safe integers, so INTEGER columns arrive as bigint.
			kind: sql<bigint>`"stats"."kind"`,
			label: sql<string>`"stats"."label"`,
			value: sql<bigint>`"stats"."value"`,
			extra: sql<bigint>`"stats"."extra"`,
		})
		.from(
			sql`
			(
				WITH filtered AS (
					SELECT ${schema.watchedHistory.mediaFileId} AS media_file_id,
						${schema.watchedHistory.durationWatched} AS duration_watched,
						${schema.watchedHistory.isFullWatch} AS is_full_watch
					FROM ${schema.watchedHistory}
					WHERE ${and(...profileConditions(profileId, since))}
				),
				totals AS (
					SELECT COALESCE(SUM(duration_watched), 0) AS watch_time,
						COALESCE(SUM(CASE WHEN is_full_watch THEN 1 ELSE 0 END), 0) AS completed
					FROM filtered
				),
				top_metadata AS (
					SELECT ${schema.mediaFiles.metadataId} AS label, COUNT(*) AS plays
					FROM filtered
					JOIN ${schema.mediaFiles} ON ${schema.mediaFiles.id} = filtered.media_file_id
					GROUP BY ${schema.mediaFiles.metadataId}
					ORDER BY plays DESC, label ASC
					LIMIT ${limit}
				),
				top_genres AS (
					SELECT ${schema.genres.name} AS label, COUNT(*) AS plays
					FROM filtered
					JOIN ${schema.mediaFiles} ON ${schema.mediaFiles.id} = filtered.media_file_id
					JOIN ${schema.metadataGenres} ON ${schema.metadataGenres.metadataId} = ${schema.mediaFiles.metadataId}
					JOIN ${schema.genres} ON ${schema.genres.id} = ${schema.metadataGenres.genreId}
					GROUP BY ${schema.genres.id}, ${schema.genres.name}
					ORDER BY plays DESC, label ASC
					LIMIT ${limit}
				)
				SELECT 0 AS kind, '' AS label, watch_time AS value, completed AS extra FROM totals
				UNION ALL
				SELECT 1 AS kind, label, plays AS value, 0 AS extra FROM top_metadata
				UNION ALL
				SELECT 2 AS kind, label, plays AS value, 0 AS extra FROM top_genres
			) AS "stats"
		`,
		)
		.orderBy(sql`"stats"."kind" ASC, "stats"."value" DESC, "stats"."label" ASC`);

	const stats = {
		totalWatchTime: 0,
		completedCount: 0,
		topMetadataIds: [] as Array<{ metadataId: string; count: number }>,
		topGenres: [] as Array<{ genre: string; count: number }>,
	};
	for (const row of rows) {
		const kind = Number(row.kind);
		if (kind === 0) {
			stats.totalWatchTime = Number(row.value);
			stats.completedCount = Number(row.extra);
		} else if (kind === 1) {
			stats.topMetadataIds.push({ metadataId: row.label, count: Number(row.value) });
		} else {
			stats.topGenres.push({ genre: row.label, count: Number(row.value) });
		}
	}

	return stats;
}
