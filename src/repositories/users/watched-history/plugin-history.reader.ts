import { and, asc, count, desc, eq, gte, type SQL, sql } from "drizzle-orm";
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

/** SQL-side totals: no history rows are loaded into memory for the summary. */
export async function findPluginHistoryTotals(
	profileId: string,
	since?: Date,
): Promise<{ totalWatchTime: number; completedCount: number }> {
	const [row] = await databaseFactory
		.getClient()
		.select({
			totalWatchTime: sql<number>`coalesce(sum(${schema.watchedHistory.durationWatched}), 0)`.mapWith(Number),
			completedCount: sql<number>`coalesce(sum(case when ${schema.watchedHistory.isFullWatch} then 1 else 0 end), 0)`.mapWith(Number),
		})
		.from(schema.watchedHistory)
		.where(and(...profileConditions(profileId, since)));

	return { totalWatchTime: row?.totalWatchTime ?? 0, completedCount: row?.completedCount ?? 0 };
}

/** Top titles by play count, bounded in SQL before the result reaches a plugin. */
export async function findPluginTopMetadataIds(profileId: string, limit: number, since?: Date) {
	return await databaseFactory
		.getClient()
		.select({ metadataId: schema.mediaFiles.metadataId, count: count() })
		.from(schema.watchedHistory)
		.innerJoin(schema.mediaFiles, eq(schema.mediaFiles.id, schema.watchedHistory.mediaFileId))
		.where(and(...profileConditions(profileId, since)))
		.groupBy(schema.mediaFiles.metadataId)
		.orderBy(desc(count()), asc(schema.mediaFiles.metadataId))
		.limit(limit);
}

/** Top genres by play count; empty when the catalog has no genre links. */
export async function findPluginTopGenres(profileId: string, limit: number, since?: Date) {
	return await databaseFactory
		.getClient()
		.select({ genre: schema.genres.name, count: count() })
		.from(schema.watchedHistory)
		.innerJoin(schema.mediaFiles, eq(schema.mediaFiles.id, schema.watchedHistory.mediaFileId))
		.innerJoin(schema.metadataGenres, eq(schema.metadataGenres.metadataId, schema.mediaFiles.metadataId))
		.innerJoin(schema.genres, eq(schema.genres.id, schema.metadataGenres.genreId))
		.where(and(...profileConditions(profileId, since)))
		.groupBy(schema.genres.id, schema.genres.name)
		.orderBy(desc(count()), asc(schema.genres.name))
		.limit(limit);
}
