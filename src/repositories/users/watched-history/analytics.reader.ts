import { and, desc, eq, gte, inArray, lt, type SQL, sql, type Subquery } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { metadataImageOn, metadataOn, posterImagesOn } from "@/integrations/drizzle-orm/utils/join-conditions.utils";
import { buildContentRatingPolicyFilter, type ContentRatingPolicyFilter } from "@/repositories/catalog/content-rating.filters";
import { topBy } from "@/utils/array/array.utils";
import { formatDateOnly } from "@/utils/time/time.utils";

import type { TopWatchedRow } from "./top-media.mapper";

/** The per-title totals a most-watched list ranks, computed by {@link findTopWatchedMedia} or {@link findTopPlayedMedia}. */
type TopTitleTotals = Subquery & {
	metadataId: SQLiteColumn;
	totalDurationWatched: SQL.Aliased<number>;
	watchCount: SQL.Aliased<number>;
	isCompleted: SQL.Aliased<boolean>;
};

/** Joins the poster and metadata onto the top titles, ordered by time played. */
function selectTopMedia<T extends TopTitleTotals>(client: DatabaseTransaction, totals: T) {
	return client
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
function watchedPlays(
	client: DatabaseTransaction,
	{ profileId, since, until }: { profileId?: string | undefined; since?: Date | undefined; until?: Date | undefined },
) {
	const conditions: SQL[] = [];
	if (profileId) conditions.push(eq(schema.watchedHistory.profileId, profileId));
	if (since) conditions.push(gte(schema.watchedHistory.watchedAt, since));
	if (until) conditions.push(lt(schema.watchedHistory.watchedAt, until));

	return client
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

type WatchedPlays = ReturnType<typeof watchedPlays>;

/**
 * Sums `plays` per title and keeps the `limit` titles with the most time played. Aggregating first and joining the
 * metadata/poster graphs afterwards ({@link selectTopMedia}) keeps the join work to the top rows. A media type filter
 * or a content-rating ceiling joins metadata before the limit so it shrinks the grouped set.
 */
function aggregateTitleTotals(
	client: DatabaseTransaction,
	plays: WatchedPlays,
	limit: number,
	mediaType?: "movie" | "tv_show",
	contentRatingPolicy?: ContentRatingPolicyFilter,
) {
	let totalsQuery = client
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

export interface TopWatchedMediaOptions {
	profileId?: string | undefined;
	since?: Date | undefined;
	until?: Date | undefined;
	limit?: number | undefined;
	mediaType?: "movie" | "tv_show" | undefined;
	contentRatingPolicy?: ContentRatingPolicyFilter | undefined;
}

export async function findTopWatchedMedia(client: DatabaseTransaction, options: TopWatchedMediaOptions): Promise<TopWatchedRow[]> {
	const totals = aggregateTitleTotals(
		client,
		watchedPlays(client, options),
		options.limit ?? 10,
		options.mediaType,
		options.contentRatingPolicy,
	);

	return await selectTopMedia(client, totals);
}

export interface WrappedTopMedia {
	/** Finished movie plays of the window, over every title. */
	moviesWatchedCount: number;
	/** Finished show plays of the window, over every title. */
	episodesWatchedCount: number;
	topMovies: TopWatchedRow[];
	topShows: TopWatchedRow[];
}

/**
 * Everything the wrapped view needs from watched history, from one grouped scan:
 * the per-type play counts and the most-watched titles of each type. The counts
 * come from every grouped title while only the listed rows are hydrated, because
 * ranking and counting share the same totals the scan already produced.
 */
export async function findWrappedTopMedia(
	client: DatabaseTransaction,
	options: Omit<TopWatchedMediaOptions, "limit" | "mediaType"> & { limit: number },
): Promise<WrappedTopMedia> {
	const plays = watchedPlays(client, options);
	const conditions: SQL[] = [];
	if (options.contentRatingPolicy) conditions.push(buildContentRatingPolicyFilter(options.contentRatingPolicy));

	const grouped = await client
		.select({
			metadataId: schema.mediaFiles.metadataId,
			type: schema.metadata.type,
			totalDurationWatched: sql<number>`sum(coalesce(${plays.durationWatched}, 0))`.mapWith(Number),
			watchCount: sql<number>`count(${plays.id})`.mapWith(Number),
			isCompleted: sql<boolean>`max(coalesce(${plays.isFullWatch}, 0)) > 0`.mapWith(Boolean),
		})
		.from(plays)
		.innerJoin(schema.mediaFiles, eq(schema.mediaFiles.id, plays.mediaFileId))
		.innerJoin(schema.metadata, metadataOn(schema.mediaFiles.metadataId))
		.where(conditions.length > 0 ? and(...conditions) : undefined)
		.groupBy(schema.mediaFiles.metadataId);

	const movieTotals: TitleTotal[] = [];
	const showTotals: TitleTotal[] = [];
	let moviesWatchedCount = 0;
	let episodesWatchedCount = 0;
	for (const row of grouped) {
		const total = {
			metadataId: row.metadataId,
			totalDurationWatched: row.totalDurationWatched,
			watchCount: row.watchCount,
			isCompleted: row.isCompleted,
		};
		if (row.type === "movie") {
			movieTotals.push(total);
			moviesWatchedCount += row.watchCount;
		} else {
			showTotals.push(total);
			episodesWatchedCount += row.watchCount;
		}
	}

	const [topMovies, topShows] = await Promise.all([
		toTopTitleRows(client, movieTotals, options.limit),
		toTopTitleRows(client, showTotals, options.limit),
	]);

	return { moviesWatchedCount, episodesWatchedCount, topMovies, topShows };
}

/**
 * One play of the admin-analytics union: finished titles from watched history plus interrupted sessions that reached
 * the minimum play time. `metadataId` is null when the media file row is gone (the sections that inner-join
 * media_files drop such plays; the totals and distribution still count them, as the SQL versions did).
 */
interface AnalyticsPlay {
	id: string;
	profileId: string;
	metadataId: string | null;
	durationWatched: number | null;
	isFullWatch: boolean;
	watchedAt: Date;
}

/** Loads the window's plays once; every admin figure derives from this one pass in memory. */
async function loadAnalyticsPlays(client: DatabaseTransaction, since: Date, minInterruptedSeconds: number): Promise<AnalyticsPlay[]> {
	const finished = client
		.select({
			id: schema.watchedHistory.id,
			profileId: schema.watchedHistory.profileId,
			metadataId: schema.mediaFiles.metadataId,
			durationWatched: schema.watchedHistory.durationWatched,
			isFullWatch: schema.watchedHistory.isFullWatch,
			watchedAt: schema.watchedHistory.watchedAt,
		})
		.from(schema.watchedHistory)
		.leftJoin(schema.mediaFiles, eq(schema.mediaFiles.id, schema.watchedHistory.mediaFileId))
		.where(gte(schema.watchedHistory.watchedAt, since));
	const interrupted = client
		.select({
			id: schema.interruptedPlaybackSessions.id,
			profileId: schema.interruptedPlaybackSessions.profileId,
			metadataId: schema.mediaFiles.metadataId,
			durationWatched: schema.interruptedPlaybackSessions.playedSeconds,
			isFullWatch: sql<boolean>`0`.mapWith(Boolean).as("is_full_watch"),
			watchedAt: schema.interruptedPlaybackSessions.endedAt,
		})
		.from(schema.interruptedPlaybackSessions)
		.leftJoin(schema.mediaFiles, eq(schema.mediaFiles.id, schema.interruptedPlaybackSessions.mediaFileId))
		.where(
			and(
				gte(schema.interruptedPlaybackSessions.endedAt, since),
				gte(schema.interruptedPlaybackSessions.playedSeconds, minInterruptedSeconds),
			),
		);
	const [finishedRows, interruptedRows] = await Promise.all([finished, interrupted]);

	return [...finishedRows, ...interruptedRows];
}

interface TitleTotal {
	metadataId: string;
	totalDurationWatched: number;
	watchCount: number;
	isCompleted: boolean;
}

/** Ranks per-title totals by time played and joins metadata/poster onto the kept rows only. */
async function toTopTitleRows(client: DatabaseTransaction, totals: TitleTotal[], limit: number): Promise<TopWatchedRow[]> {
	const ranked = topBy(totals, limit, (total) => total.totalDurationWatched);
	if (ranked.length === 0) return [];

	const rows = await client
		.select({
			id: schema.metadata.id,
			title: schema.metadata.title,
			type: schema.metadata.type,
			releaseDate: schema.metadata.releaseDate,
			posterImageId: schema.metadataImages.imageId,
			posterImageUpdatedAt: schema.images.updatedAt,
		})
		.from(schema.metadata)
		.leftJoin(schema.metadataImages, posterImagesOn(schema.metadata.id))
		.leftJoin(schema.images, metadataImageOn)
		.where(
			inArray(
				schema.metadata.id,
				ranked.map((row) => row.metadataId),
			),
		);
	const byId = new Map(rows.map((row) => [row.id, row]));

	return ranked.flatMap((total) => {
		const row = byId.get(total.metadataId);

		return row
			? [{ ...row, totalDurationWatched: total.totalDurationWatched, watchCount: total.watchCount, isCompleted: total.isCompleted }]
			: [];
	});
}

export interface TopPlayedMediaOptions {
	since: Date;
	minInterruptedSeconds: number;
	limit?: number;
}

/** Most-played titles by time played, over the same plays as {@link findGlobalAnalytics}. */
export async function findTopPlayedMedia(
	client: DatabaseTransaction,
	{ since, minInterruptedSeconds, limit = 10 }: TopPlayedMediaOptions,
): Promise<TopWatchedRow[]> {
	const plays = await loadAnalyticsPlays(client, since, minInterruptedSeconds);
	const totals = new Map<string, TitleTotal>();
	for (const play of plays) {
		if (play.metadataId === null) continue;
		let total = totals.get(play.metadataId);
		if (!total) {
			total = { metadataId: play.metadataId, totalDurationWatched: 0, watchCount: 0, isCompleted: false };
			totals.set(play.metadataId, total);
		}
		total.totalDurationWatched += play.durationWatched ?? 0;
		total.watchCount += 1;
		if (play.isFullWatch) total.isCompleted = true;
	}

	return await toTopTitleRows(client, [...totals.values()], limit);
}

interface ProfileTotal {
	seconds: number;
	titles: Set<string>;
	lastWatchedAt: Date;
}

interface DistributionGroup {
	dayOfWeek: number;
	hour: number;
	day: string;
	dayNumber: number;
	seconds: number;
	playCount: number;
}

/** Days from 1970-01-01 to the civil date, so one local day has one integer key regardless of DST. */
function daysFromCivil(year: number, month: number, day: number): number {
	const shiftedYear = month <= 2 ? year - 1 : year;
	const era = Math.floor((shiftedYear >= 0 ? shiftedYear : shiftedYear - 399) / 400);
	const yearOfEra = shiftedYear - era * 400;
	const dayOfYear = Math.floor((153 * (month > 2 ? month - 3 : month + 9) + 2) / 5) + day - 1;
	const dayOfEra = yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear;

	return era * 146097 + dayOfEra - 719468;
}

export interface GlobalAnalyticsOptions {
	since: Date;
	minInterruptedSeconds: number;
	topLimit?: number;
}

/** Admin dashboard figures over finished titles and interrupted sessions since `since`, computed in one pass. */
export async function findGlobalAnalytics(
	client: DatabaseTransaction,
	{ since, minInterruptedSeconds, topLimit = 10 }: GlobalAnalyticsOptions,
) {
	const [plays, profileRows] = await Promise.all([loadAnalyticsPlays(client, since, minInterruptedSeconds), loadProfileInfos(client)]);
	const profileById = new Map(profileRows.map((row) => [row.id, row]));

	let totalSeconds = 0;
	let totalPlays = 0;
	let completedPlays = 0;
	const activeProfiles = new Set<string>();
	const profileTotals = new Map<string, ProfileTotal>();
	const titleTotals = new Map<string, TitleTotal>();
	const distribution = new Map<number, DistributionGroup>();
	for (const play of plays) {
		const seconds = play.durationWatched ?? 0;
		totalSeconds += seconds;
		totalPlays += 1;
		if (play.isFullWatch) completedPlays += 1;
		activeProfiles.add(play.profileId);

		const watchedAt = play.watchedAt;
		const dayOfWeek = watchedAt.getDay();
		const hour = watchedAt.getHours();
		const dayNumber = daysFromCivil(watchedAt.getFullYear(), watchedAt.getMonth() + 1, watchedAt.getDate());
		const groupKey = (dayNumber * 7 + dayOfWeek) * 24 + hour;
		let group = distribution.get(groupKey);
		if (!group) {
			group = { dayOfWeek, hour, day: formatDateOnly(watchedAt), dayNumber, seconds: 0, playCount: 0 };
			distribution.set(groupKey, group);
		}
		group.seconds += seconds;
		group.playCount += 1;

		if (play.metadataId === null) continue;
		let title = titleTotals.get(play.metadataId);
		if (!title) {
			title = { metadataId: play.metadataId, totalDurationWatched: 0, watchCount: 0, isCompleted: false };
			titleTotals.set(play.metadataId, title);
		}
		title.totalDurationWatched += seconds;
		title.watchCount += 1;
		if (play.isFullWatch) title.isCompleted = true;

		if (!profileById.has(play.profileId)) continue;
		let profile = profileTotals.get(play.profileId);
		if (!profile) {
			profile = { seconds: 0, titles: new Set(), lastWatchedAt: play.watchedAt };
			profileTotals.set(play.profileId, profile);
		}
		profile.seconds += seconds;
		profile.titles.add(play.metadataId);
		if (play.watchedAt > profile.lastWatchedAt) profile.lastWatchedAt = play.watchedAt;
	}

	const leaderboard = buildLeaderboard(profileTotals, profileById);
	const [recentPlays, topPlayed] = await Promise.all([
		buildRecentPlays(client, plays, profileById),
		toTopTitleRows(client, [...titleTotals.values()], topLimit),
	]);
	const { hourlyRows, dailyRows } = buildDistribution(distribution);

	return {
		totalMinutes: Math.round(totalSeconds / 60),
		totalPlays,
		completedPlays,
		activeUsers: activeProfiles.size,
		leaderboard,
		recentPlays,
		hourlyRows,
		dailyRows,
		topPlayed,
	};
}

type ProfileInfo = Awaited<ReturnType<typeof loadProfileInfos>>[number];

/** Every profile with its user, for the leaderboard and recent-plays joins (a few hundred rows at most). */
async function loadProfileInfos(client: DatabaseTransaction) {
	return await client
		.select({
			id: schema.profiles.id,
			profileName: schema.profiles.name,
			profileAvatar: schema.profiles.avatarUrl,
			userName: schema.users.name,
			userEmail: schema.users.email,
		})
		.from(schema.profiles)
		.innerJoin(schema.users, eq(schema.users.id, schema.profiles.userId));
}

/** Top-10 profiles by minutes played; plays of profiles with no user row never reach a total, as the inner joins did. */
function buildLeaderboard(profileTotals: Map<string, ProfileTotal>, profileById: Map<string, ProfileInfo>) {
	return [...profileTotals.entries()]
		.map(([profileId, total]) => ({ profileId, ...total }))
		.toSorted((left, right) => right.seconds - left.seconds)
		.slice(0, 10)
		.flatMap((total) => {
			const profile = profileById.get(total.profileId);
			if (!profile) return [];

			return [
				{
					profileId: total.profileId,
					profileName: profile.profileName,
					profileAvatar: profile.profileAvatar,
					userName: profile.userName,
					userEmail: profile.userEmail,
					totalMinutes: Math.round(total.seconds / 60),
					titlesCount: total.titles.size,
					lastWatchedAt: total.lastWatchedAt,
				},
			];
		});
}

/** The 15 most recent plays that join to a profile and a title, newest first. */
async function buildRecentPlays(client: DatabaseTransaction, plays: AnalyticsPlay[], profileById: Map<string, ProfileInfo>) {
	const candidates = plays
		.filter((play) => play.metadataId !== null && profileById.has(play.profileId))
		.toSorted((left, right) => right.watchedAt.getTime() - left.watchedAt.getTime());
	const recent: Array<{
		id: string;
		profileName: string;
		userName: string;
		title: string;
		mediaType: "movie" | "tv_show";
		posterImageId: string | null;
		durationWatched: number | null;
		isFullWatch: boolean;
		watchedAt: Date;
	}> = [];
	let cursor = 0;
	while (recent.length < 15 && cursor < candidates.length) {
		const batch = candidates.slice(cursor, cursor + (15 - recent.length));
		cursor += batch.length;
		const metadataIds = [...new Set(batch.flatMap((play) => (play.metadataId === null ? [] : [play.metadataId])))];
		const rows = await client
			.select({
				id: schema.metadata.id,
				title: schema.metadata.title,
				type: schema.metadata.type,
				posterImageId: schema.metadataImages.imageId,
			})
			.from(schema.metadata)
			.leftJoin(schema.metadataImages, posterImagesOn(schema.metadata.id))
			.where(inArray(schema.metadata.id, metadataIds));
		const titleById = new Map(rows.map((row) => [row.id, row]));
		for (const play of batch) {
			const title = play.metadataId === null ? undefined : titleById.get(play.metadataId);
			const profile = profileById.get(play.profileId);
			if (!(title && profile) || recent.length >= 15) continue;
			recent.push({
				id: play.id,
				profileName: profile.profileName,
				userName: profile.userName,
				title: title.title,
				mediaType: title.type,
				posterImageId: title.posterImageId,
				durationWatched: play.durationWatched,
				isFullWatch: play.isFullWatch,
				watchedAt: play.watchedAt,
			});
		}
	}

	return recent;
}

/** Minutes and plays grouped by weekday/hour and by local day, merged from the per-(weekday, hour, day) groups. */
export function buildDistribution(groups: Map<number, DistributionGroup>) {
	const hourlyBySlot: Array<{ dayOfWeek: number; hour: number; minutes: number } | undefined> = [];
	const dailyByDay = new Map<number, { day: string; minutes: number; playCount: number }>();
	const ordered = [...groups.values()];
	ordered.sort((left, right) => {
		if (left.dayOfWeek !== right.dayOfWeek) return left.dayOfWeek - right.dayOfWeek;
		if (left.hour !== right.hour) return left.hour - right.hour;
		if (left.day === right.day) return 0;
		return left.day < right.day ? -1 : 1;
	});

	for (const group of ordered) {
		const minutes = group.seconds / 60;
		const slotIndex = group.dayOfWeek * 24 + group.hour;
		const slot = hourlyBySlot[slotIndex];
		if (slot) slot.minutes += minutes;
		else hourlyBySlot[slotIndex] = { dayOfWeek: group.dayOfWeek, hour: group.hour, minutes };

		const dayRow = dailyByDay.get(group.dayNumber);
		if (dayRow) {
			dayRow.minutes += minutes;
			dayRow.playCount += group.playCount;
		} else {
			dailyByDay.set(group.dayNumber, { day: group.day, minutes, playCount: group.playCount });
		}
	}

	const hourlyRows = hourlyBySlot.flatMap((slot) => (slot ? [{ ...slot, minutes: Math.round(slot.minutes) }] : []));
	const dailyRows = [...dailyByDay.values()]
		.map((row) => ({ ...row, minutes: Math.round(row.minutes) }))
		.toSorted((left, right) => left.day.localeCompare(right.day));

	return { hourlyRows, dailyRows };
}
