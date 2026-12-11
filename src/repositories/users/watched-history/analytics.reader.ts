import { and, desc, eq, gte, lt, type SQL, type Subquery, sql } from "drizzle-orm";
import { type SQLiteColumn, unionAll } from "drizzle-orm/sqlite-core";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { metadataImageOn, metadataOn, posterImagesOn } from "@/integrations/drizzle-orm/utils/join-conditions.utils";
import { buildContentRatingPolicyFilter, type ContentRatingPolicyFilter } from "@/repositories/catalog/metadata/metadata-filters.utils";
import type { TopWatchedRow } from "./top-media.mapper";

/**
 * Plays the admin analytics count: finished titles from watched history plus interrupted sessions that reached the
 * minimum play time. Both arms share one column set; an interrupted session is never a full watch.
 */
function analyticsPlays(since: Date, minInterruptedSeconds: number) {
	const client = databaseFactory.getClient();
	const finished = client
		.select({
			id: schema.watchedHistory.id,
			profileId: schema.watchedHistory.profileId,
			mediaFileId: schema.watchedHistory.mediaFileId,
			durationWatched: schema.watchedHistory.durationWatched,
			isFullWatch: schema.watchedHistory.isFullWatch,
			watchedAt: schema.watchedHistory.watchedAt,
		})
		.from(schema.watchedHistory)
		.where(gte(schema.watchedHistory.watchedAt, since));
	const interrupted = client
		.select({
			id: schema.interruptedPlaybackSessions.id,
			profileId: schema.interruptedPlaybackSessions.profileId,
			mediaFileId: schema.interruptedPlaybackSessions.mediaFileId,
			durationWatched: schema.interruptedPlaybackSessions.playedSeconds,
			isFullWatch: sql<boolean>`0`.mapWith(Boolean).as("is_full_watch"),
			watchedAt: schema.interruptedPlaybackSessions.endedAt,
		})
		.from(schema.interruptedPlaybackSessions)
		.where(
			and(
				gte(schema.interruptedPlaybackSessions.endedAt, since),
				gte(schema.interruptedPlaybackSessions.playedSeconds, minInterruptedSeconds),
			),
		);

	return unionAll(finished, interrupted).as("plays");
}

type AnalyticsPlays = ReturnType<typeof analyticsPlays>;

/** Whole minutes played across the given plays, rounded. */
function playedMinutes(plays: AnalyticsPlays): SQL<number> {
	return sql<number>`round(sum(coalesce(${plays.durationWatched}, 0)) / 60.0)`.mapWith(Number);
}

/** The per-title totals a most-watched list ranks, computed by {@link findTopWatchedMedia} or {@link findTopPlayedMedia}. */
type TopTitleTotals = Subquery & {
	metadataId: SQLiteColumn;
	totalDurationWatched: SQL.Aliased<number>;
	watchCount: SQL.Aliased<number>;
	isCompleted: SQL.Aliased<boolean>;
};

/** Joins the poster and metadata onto the top titles, ordered by time played. */
function selectTopMedia<T extends TopTitleTotals>(totals: T) {
	return databaseFactory
		.getClient()
		.select({
			id: schema.metadata.id,
			title: schema.metadata.title,
			type: schema.metadata.type,
			releaseDate: schema.metadata.releaseDate,
			posterImageId: schema.metadataImages.imageId,
			posterImageUpdatedAt: schema.images.updatedAt,
			totalDurationWatched: sql<number>`${totals.totalDurationWatched}`.mapWith(Number),
			watchCount: sql<number>`${totals.watchCount}`.mapWith(Number),
			isCompleted: sql<boolean>`${totals.isCompleted}`.mapWith(Boolean),
		})
		.from(totals)
		.innerJoin(schema.metadata, metadataOn(totals.metadataId))
		.leftJoin(schema.metadataImages, posterImagesOn(schema.metadata.id))
		.leftJoin(schema.images, metadataImageOn)
		.orderBy(desc(totals.totalDurationWatched));
}

/** Finished-title plays from watched history, narrowed to one profile and time window. */
function watchedPlays({ profileId, since, until }: { profileId?: string | undefined; since?: Date | undefined; until?: Date | undefined }) {
	const conditions: SQL[] = [];
	if (profileId) conditions.push(eq(schema.watchedHistory.profileId, profileId));
	if (since) conditions.push(gte(schema.watchedHistory.watchedAt, since));
	if (until) conditions.push(lt(schema.watchedHistory.watchedAt, until));

	return databaseFactory
		.getClient()
		.select({
			id: schema.watchedHistory.id,
			profileId: schema.watchedHistory.profileId,
			mediaFileId: schema.watchedHistory.mediaFileId,
			durationWatched: schema.watchedHistory.durationWatched,
			isFullWatch: schema.watchedHistory.isFullWatch,
			watchedAt: schema.watchedHistory.watchedAt,
		})
		.from(schema.watchedHistory)
		.where(conditions.length > 0 ? and(...conditions) : undefined)
		.as("plays");
}

/**
 * Sums `plays` per title and keeps the `limit` titles with the most time played. Aggregating first and joining the
 * metadata/poster graphs afterwards ({@link selectTopMedia}) keeps the join work to the top rows. A media type filter
 * or a content-rating ceiling joins metadata before the limit so it shrinks the grouped set.
 */
function aggregateTitleTotals(
	plays: AnalyticsPlays,
	limit: number,
	mediaType?: "movie" | "tv_show",
	contentRatingPolicy?: ContentRatingPolicyFilter,
) {
	let totalsQuery = databaseFactory
		.getClient()
		.select({
			metadataId: schema.mediaFiles.metadataId,
			totalDurationWatched: sql<number>`sum(coalesce(${plays.durationWatched}, 0))`.mapWith(Number).as("total_duration"),
			watchCount: sql<number>`count(${plays.id})`.mapWith(Number).as("watch_count"),
			isCompleted: sql<boolean>`max(coalesce(${plays.isFullWatch}, 0)) > 0`.mapWith(Boolean).as("is_completed"),
		})
		.from(plays)
		.innerJoin(schema.mediaFiles, eq(schema.mediaFiles.id, plays.mediaFileId))
		.$dynamic();
	const titleConditions: SQL[] = [];
	if (mediaType) titleConditions.push(eq(schema.metadata.type, mediaType));
	if (mediaType || contentRatingPolicy) {
		totalsQuery = totalsQuery.innerJoin(schema.metadata, metadataOn(schema.mediaFiles.metadataId));
	}
	if (contentRatingPolicy) titleConditions.push(buildContentRatingPolicyFilter(contentRatingPolicy));

	return totalsQuery
		.where(titleConditions.length > 0 ? and(...titleConditions) : undefined)
		.groupBy(schema.mediaFiles.metadataId)
		.orderBy(desc(sql`sum(coalesce(${plays.durationWatched}, 0))`))
		.limit(limit)
		.as("top");
}

export async function findTopWatchedMedia(options: {
	profileId?: string | undefined;
	since?: Date | undefined;
	until?: Date | undefined;
	limit?: number | undefined;
	mediaType?: "movie" | "tv_show" | undefined;
	contentRatingPolicy?: ContentRatingPolicyFilter | undefined;
}): Promise<TopWatchedRow[]> {
	const totals = aggregateTitleTotals(watchedPlays(options), options.limit ?? 10, options.mediaType, options.contentRatingPolicy);

	return await selectTopMedia(totals);
}

/** Most-played titles by time played, over the same plays as {@link findGlobalAnalytics}. */
export async function findTopPlayedMedia({
	since,
	minInterruptedSeconds,
	limit = 10,
}: {
	since: Date;
	minInterruptedSeconds: number;
	limit?: number;
}): Promise<TopWatchedRow[]> {
	const totals = aggregateTitleTotals(analyticsPlays(since, minInterruptedSeconds), limit);

	return await selectTopMedia(totals);
}

/** Admin dashboard figures over finished titles and interrupted sessions since `since`. */
export async function findGlobalAnalytics({ since, minInterruptedSeconds }: { since: Date; minInterruptedSeconds: number }) {
	const plays = analyticsPlays(since, minInterruptedSeconds);

	const [overall, leaderboard, recentPlays, { hourlyRows, dailyRows }] = await Promise.all([
		fetchAnalyticsTotals(plays),
		fetchAnalyticsLeaderboard(plays),
		fetchAnalyticsRecentPlays(plays),
		fetchAnalyticsDistribution(plays),
	]);

	return {
		totalMinutes: overall?.totalMinutes ?? 0,
		totalPlays: overall?.totalPlays ?? 0,
		completedPlays: overall?.completedPlays ?? 0,
		activeUsers: overall?.activeUsers ?? 0,
		leaderboard,
		recentPlays,
		hourlyRows,
		dailyRows,
	};
}

async function fetchAnalyticsTotals(plays: AnalyticsPlays) {
	const [overall] = await databaseFactory
		.getClient()
		.select({
			totalMinutes: playedMinutes(plays),
			totalPlays: sql<number>`count(${plays.id})`.mapWith(Number),
			completedPlays: sql<number>`coalesce(sum(${plays.isFullWatch}), 0)`.mapWith(Number),
			activeUsers: sql<number>`count(distinct ${plays.profileId})`.mapWith(Number),
		})
		.from(plays);

	return overall;
}

async function fetchAnalyticsLeaderboard(plays: AnalyticsPlays) {
	return await databaseFactory
		.getClient()
		.select({
			profileId: schema.profiles.id,
			profileName: schema.profiles.name,
			profileAvatar: schema.profiles.avatarUrl,
			userName: schema.users.name,
			userEmail: schema.users.email,
			totalMinutes: playedMinutes(plays),
			titlesCount: sql<number>`count(distinct ${schema.mediaFiles.metadataId})`.mapWith(Number),
			// max() returns the raw timestamp column: epoch seconds as a bigint, not a decoded Date.
			lastWatchedAt: sql<bigint | null>`max(${plays.watchedAt})`.mapWith((seconds) => (seconds ? new Date(Number(seconds) * 1000) : null)),
		})
		.from(plays)
		.innerJoin(schema.profiles, eq(schema.profiles.id, plays.profileId))
		.innerJoin(schema.users, eq(schema.users.id, schema.profiles.userId))
		.innerJoin(schema.mediaFiles, eq(schema.mediaFiles.id, plays.mediaFileId))
		.groupBy(schema.profiles.id)
		.orderBy(desc(sql`sum(coalesce(${plays.durationWatched}, 0))`))
		.limit(10);
}

async function fetchAnalyticsRecentPlays(plays: AnalyticsPlays) {
	return await databaseFactory
		.getClient()
		.select({
			id: plays.id,
			profileName: schema.profiles.name,
			userName: schema.users.name,
			title: schema.metadata.title,
			mediaType: schema.metadata.type,
			posterImageId: schema.metadataImages.imageId,
			durationWatched: plays.durationWatched,
			isFullWatch: plays.isFullWatch,
			watchedAt: plays.watchedAt,
		})
		.from(plays)
		.innerJoin(schema.profiles, eq(schema.profiles.id, plays.profileId))
		.innerJoin(schema.users, eq(schema.users.id, schema.profiles.userId))
		.innerJoin(schema.mediaFiles, eq(schema.mediaFiles.id, plays.mediaFileId))
		.innerJoin(schema.metadata, metadataOn(schema.mediaFiles.metadataId))
		.leftJoin(schema.metadataImages, posterImagesOn(schema.metadata.id))
		.orderBy(desc(plays.watchedAt))
		.limit(15);
}

/** Minutes and plays grouped by weekday/hour and by local day, merged in memory from one grouped read. */
async function fetchAnalyticsDistribution(plays: AnalyticsPlays) {
	const groupedRows = await databaseFactory
		.getClient()
		.select({
			dayOfWeek: sql<number>`cast(strftime('%w', ${plays.watchedAt}, 'unixepoch', 'localtime') as integer)`.mapWith(Number),
			hour: sql<number>`cast(strftime('%H', ${plays.watchedAt}, 'unixepoch', 'localtime') as integer)`.mapWith(Number),
			day: sql<string>`date(${plays.watchedAt}, 'unixepoch', 'localtime')`,
			minutes: sql<number>`sum(coalesce(${plays.durationWatched}, 0)) / 60.0`.mapWith(Number),
			playCount: sql<number>`count(*)`.mapWith(Number),
		})
		.from(plays)
		.groupBy(
			sql`strftime('%w', ${plays.watchedAt}, 'unixepoch', 'localtime')`,
			sql`strftime('%H', ${plays.watchedAt}, 'unixepoch', 'localtime')`,
			sql`date(${plays.watchedAt}, 'unixepoch', 'localtime')`,
		);

	const hourlyBySlot = new Map<string, { dayOfWeek: number; hour: number; minutes: number }>();
	const dailyByDay = new Map<string, { day: string; minutes: number; playCount: number }>();
	for (const row of groupedRows) {
		const slotKey = `${row.dayOfWeek}:${row.hour}`;
		const slot = hourlyBySlot.get(slotKey);
		if (slot) slot.minutes += row.minutes;
		else hourlyBySlot.set(slotKey, { dayOfWeek: row.dayOfWeek, hour: row.hour, minutes: row.minutes });

		const dayRow = dailyByDay.get(row.day);
		if (dayRow) {
			dayRow.minutes += row.minutes;
			dayRow.playCount += row.playCount;
		} else {
			dailyByDay.set(row.day, { day: row.day, minutes: row.minutes, playCount: row.playCount });
		}
	}

	const hourlyRows = [...hourlyBySlot.values()].map((slot) => ({ ...slot, minutes: Math.round(slot.minutes) }));
	const dailyRows = [...dailyByDay.values()]
		.map((row) => ({ ...row, minutes: Math.round(row.minutes) }))
		.toSorted((left, right) => left.day.localeCompare(right.day));

	return { hourlyRows, dailyRows };
}
