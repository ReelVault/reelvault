import type {
	CreateWatchedHistory,
	CursorPaginationQuery,
	FieldsQuery,
	GenreDistribution,
	InsightsRange,
	PaginatedResponse,
	ProfileInsights,
	SelectFields,
	TopWatchedMedia,
	WatchedHistoryFilters,
	WatchedHistorySorting,
	WatchedHistoryWithRelations,
	WrappedInsights,
} from "@reelvault/sdk/common";
import { DAY } from "@/config/server/server.constants";
import { decodeCursorFor, encodeCursor } from "@/integrations/drizzle-orm/query/keyset/keyset-cursor.utils";
import { createPageResponse, parsePagination } from "@/integrations/drizzle-orm/query/pagination.utils";
import { applyFields, parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { mediaRepository } from "@/repositories/media-files.repository";
import type { ContentRatingPolicyFilter } from "@/repositories/metadata-filters.utils";
import { buildHourlyHeatmap, recentDayKeys } from "@/repositories/watched-history/analytics.utils";
import type { InsightAggregate } from "@/repositories/watched-history/insights.reader";
import { watchedHistoryRepository } from "@/repositories/watched-history.repository";
import { playbackProgressService } from "@/services/playback/playback-progress.service";
import { allowedMetadataIdsForProfile } from "@/services/users/profile-rating.service";
import { toTopWatchedMedia } from "@/services/users/top-media.mapper";
import { maxBy, unique } from "@/utils/array.utils";
import { assertFound, assertProfileId } from "@/utils/domain.errors";
import { createLogger } from "@/utils/logger.utils";
import { assertPaginationMode } from "@/utils/pagination.utils";
import { runSafely } from "@/utils/safe-execute.utils";
import { clearProfileInsights, invalidateProfileCaches, profileInsightsCache, wrappedInsightsCache } from "./cache-invalidation.cache";
import { assertTitleAllowedForProfile, contentRatingPolicyForProfile } from "./content-rating.service";
import { allowsAllContent, resolveProfilePolicy } from "./profile-policy.service";

const RANGE_DAYS: Record<InsightsRange, number> = { "7d": 7, "30d": 30, "90d": 90, "1y": 365, all: 365 };
/** All-time totals cover every play, but the chart shows only the most recent month. */
const ALL_TIME_CHART_DAYS = 30;

/** Titles listed in the wrapped view. */
const WRAPPED_TOP_LIMIT = 5;
/**
 * Passed as the repository's limit so the year's watch counts come from every
 * title, not only the ones the list shows.
 */
const ALL_TITLES_LIMIT = Number.MAX_SAFE_INTEGER;
/** A restricted read walks the unfiltered history in bounded pages before slicing it. */
const MAX_RATING_READ_PAGE = 500;

export const watchedHistoryService = {
	serviceName: "WatchedHistoryService",
	logger: createLogger("WatchedHistoryService"),

	clearCache(profileId?: string): void {
		if (profileId) {
			clearProfileInsights(profileId);
		} else {
			profileInsightsCache.clear();
			wrappedInsightsCache.clear();
		}
	},

	async getAll<F extends string>(
		query: CursorPaginationQuery & FieldsQuery<F> & WatchedHistoryFilters & WatchedHistorySorting,
		profileId?: string,
	): Promise<PaginatedResponse<SelectFields<WatchedHistoryWithRelations, F>>> {
		return await runSafely(watchedHistoryService, "getAll", async () => {
			assertProfileId(profileId);
			assertPaginationMode(query);
			const fields = parseFields({ fields: query.fields });

			const policy = await resolveProfilePolicy(profileId);
			if (allowsAllContent(policy)) {
				const page = await watchedHistoryRepository.findPage(profileId, query);

				return { ...page, data: page.data.map((row) => applyFields(row, fields)) };
			}

			// Keyset and offset pages both slice after the ceiling: a play of an
			// excluded title can never consume a slot or inflame the total.
			const probe = await watchedHistoryRepository.findPage(profileId, { ...query, cursor: undefined, limit: 1, page: 1 });
			const all: WatchedHistoryWithRelations[] = [];
			for (let pageNumber = 1; pageNumber <= Math.ceil(probe.total / MAX_RATING_READ_PAGE); pageNumber++) {
				const chunk = await watchedHistoryRepository.findPage(profileId, {
					...query,
					cursor: undefined,
					limit: MAX_RATING_READ_PAGE,
					page: pageNumber,
				});
				all.push(...chunk.data);
			}
			const allowed = await allowedMetadataIdsForProfile(profileId, unique(all.map((row) => row.metadata.id)), policy);
			const visible = all.filter((row) => allowed.has(row.metadata.id));

			const sortBy = query.sortBy ?? "watchedAt";
			const sortOrder = query.sortOrder ?? "desc";
			const cursorMode = sortBy === "watchedAt" && sortOrder === "desc";
			const cursor = decodeCursorFor(query.cursor, cursorMode, "Pagination cursor requires descending watchedAt sorting");
			let seeked = visible;
			if (cursor) {
				const position = new Date(cursor.createdAt);
				seeked = visible.filter((row) => row.watchedAt < position || (row.watchedAt.getTime() === cursor.createdAt && row.id < cursor.id));
			}
			const pagination = parsePagination(query);
			const offset = cursor ? 0 : pagination.offset;
			const data = seeked.slice(offset, offset + pagination.limit);
			const page = createPageResponse({
				total: visible.length,
				pagination: cursor ? { ...pagination, page: 1, offset: 0 } : pagination,
				data: data.map((row) => applyFields(row, fields)),
			});

			if (!cursor || data.length === 0 || seeked.length <= offset + data.length) return page;

			const last = data.at(-1);
			if (!last) return page;

			return { ...page, nextCursor: encodeCursor({ createdAt: last.watchedAt.getTime(), id: last.id }) };
		});
	},

	async sync(body: CreateWatchedHistory, profileId?: string): Promise<{ success: true }> {
		return await runSafely(watchedHistoryService, "sync", async () => {
			assertProfileId(profileId);

			// A stale catalog id would otherwise surface as an FK violation (500).
			const mediaFile = await mediaRepository.findByIdForRead(body.mediaFileId, { fields: "id,metadataId,duration" });
			assertFound(mediaFile, "MediaFile", body.mediaFileId);
			// History is a read-filtered list, so its writes answer the same 404 for a
			// title the profile's ceiling hides instead of recording it behind the filter.
			await assertTitleAllowedForProfile(profileId, mediaFile.metadataId);

			// A finished file takes the playback path: progress and history are written in one
			// transaction (a second mark adds no history row), the title leaves the watchlist when
			// the profile asked for that, and the profile caches are dropped.
			if (body.isFullWatch === true) {
				await playbackProgressService.setWatchStateBulk({ mediaFileIds: [body.mediaFileId], watched: true }, profileId);

				return { success: true };
			}

			await watchedHistoryRepository.recordPlay({ ...body, profileId });
			invalidateProfileCaches(profileId);

			return { success: true };
		});
	},

	async getInsights(range: InsightsRange, profileId?: string): Promise<ProfileInsights> {
		assertProfileId(profileId);
		const contentRatingPolicy = await contentRatingPolicyForProfile(profileId);
		// A policy change does not reach this cache, so the ceiling is part of the key:
		// a tightened policy computes a fresh page instead of serving the old one.
		const cacheKey = `${profileId}:insights:${range}:${ratingCacheFingerprint(contentRatingPolicy)}`;

		return await profileInsightsCache.getOrSet(cacheKey, async () => {
			const now = new Date();
			const days = RANGE_DAYS[range];
			const isAllTime = range === "all";
			let since = new Date(now.getTime() - days * DAY);
			const previousSince = new Date(since.getTime() - days * DAY);

			if (isAllTime) {
				// All time starts at the profile's first play; without history the epoch is the only bound.
				const firstWatchedAt = await watchedHistoryRepository.findFirstWatchedAt(profileId, contentRatingPolicy);
				since = firstWatchedAt ?? new Date(0);
			}

			// An all-time total has no earlier window to compare against.
			let previousRowsPromise: Promise<InsightAggregate[]>;
			if (isAllTime) previousRowsPromise = Promise.resolve([]);
			else previousRowsPromise = watchedHistoryRepository.findInsightAggregates(profileId, previousSince, since, contentRatingPolicy);

			const [currentRows, previousRows, topMoviesRaw, topShowsRaw] = await Promise.all([
				watchedHistoryRepository.findInsightAggregates(profileId, since, now, contentRatingPolicy),
				previousRowsPromise,
				watchedHistoryRepository.findTopWatchedMedia({ profileId, since, limit: 10, mediaType: "movie", contentRatingPolicy }),
				watchedHistoryRepository.findTopWatchedMedia({ profileId, since, limit: 10, mediaType: "tv_show", contentRatingPolicy }),
			]);

			const totalMinutes = sumMinutes(currentRows);
			const previousPeriodMinutes = isAllTime ? null : sumMinutes(previousRows);
			let spanDays = days;
			if (isAllTime) {
				spanDays = Math.max(1, Math.ceil((now.getTime() - since.getTime()) / DAY));
			}

			let longestSessionSeconds = 0;
			let completedCount = 0;

			for (const row of currentRows) {
				if (row.durationMax > longestSessionSeconds) longestSessionSeconds = row.durationMax;

				completedCount += row.fullWatchCount;
			}

			const metadataMinutes = accumulateMinutes(currentRows);

			const relations = await watchedHistoryRepository.findInsightRelations([...metadataMinutes.keys()]);
			const genreAggregated = aggregateMinutesByName(relations.genres, metadataMinutes);
			const genresDistribution = computeGenresDistributionFromAggregated(genreAggregated, totalMinutes);

			const topMovies: TopWatchedMedia[] = topMoviesRaw.map((m) => toTopWatchedMedia(m));

			const topShows: TopWatchedMedia[] = topShowsRaw.map((s) => toTopWatchedMedia(s));

			return {
				range,
				totalMinutes,
				previousPeriodMinutes,
				dailyAverageMinutes: Math.round(totalMinutes / Math.max(1, spanDays)),
				titlesWatched: metadataMinutes.size,
				completedTitlesCount: completedCount,
				longestSessionMinutes: toWatchedMinutes(longestSessionSeconds),
				topGenre: topFromAggregated(genreAggregated),
				topActor: topRelation(relations.actors, metadataMinutes),
				topMovies,
				topShows,
				genresDistribution,
				hourlyHeatmap: buildHourlyHeatmap(
					currentRows.map((row) => ({ dayOfWeek: row.dayOfWeek, hour: row.hour, minutes: toWatchedMinutes(row.durationSum) })),
				),
				dailyActivity: activityByDay(currentRows, isAllTime ? ALL_TIME_CHART_DAYS : days, now),
			};
		});
	},

	async getWrapped(year: number, profileId?: string): Promise<WrappedInsights> {
		assertProfileId(profileId);
		const contentRatingPolicy = await contentRatingPolicyForProfile(profileId);
		// Same rule as the insight page: the ceiling is part of the cache key.
		const cacheKey = `${profileId}:wrapped:${year}:${ratingCacheFingerprint(contentRatingPolicy)}`;

		return await wrappedInsightsCache.getOrSet(cacheKey, async () => {
			const since = new Date(year, 0, 1, 0, 0, 0);
			const until = new Date(year + 1, 0, 1, 0, 0, 0);

			const [rows, moviesRaw, showsRaw] = await Promise.all([
				watchedHistoryRepository.findInsightAggregates(profileId, since, until, contentRatingPolicy),
				watchedHistoryRepository.findTopWatchedMedia({
					profileId,
					since,
					until,
					limit: ALL_TITLES_LIMIT,
					mediaType: "movie",
					contentRatingPolicy,
				}),
				watchedHistoryRepository.findTopWatchedMedia({
					profileId,
					since,
					until,
					limit: ALL_TITLES_LIMIT,
					mediaType: "tv_show",
					contentRatingPolicy,
				}),
			]);

			const totalMinutes = sumMinutes(rows);
			const totalDays = Number((totalMinutes / 1440).toFixed(1));

			const metadataMinutes = accumulateMinutes(rows);
			const monthTotals = new Map<number, number>();
			const weekdayTotals = new Map<number, number>();
			const dayTotals = new Map<string, number>();

			for (const row of rows) {
				const durationMinutes = toWatchedMinutes(row.durationSum);

				const m = row.month - 1;
				const previousMonth = monthTotals.get(m) ?? 0;
				monthTotals.set(m, previousMonth + durationMinutes);

				const d = row.dayOfWeek;
				const previousWeekday = weekdayTotals.get(d) ?? 0;
				weekdayTotals.set(d, previousWeekday + durationMinutes);

				if (row.day) {
					const previousDay = dayTotals.get(row.day) ?? 0;
					dayTotals.set(row.day, previousDay + durationMinutes);
				}
			}

			const relations = await watchedHistoryRepository.findInsightRelations([...metadataMinutes.keys()]);
			const topGenres = computeGenresDistributionFromAggregated(aggregateMinutesByName(relations.genres, metadataMinutes), totalMinutes);
			const topActors = computeRankedActors(relations.actors, metadataMinutes);

			// Peak month calculation (0-based month index — the frontend formats it).
			const peakMonthEntry = maxBy([...monthTotals.entries()], ([, minutes]) => minutes);
			const peakMonth = peakMonthEntry && peakMonthEntry[1] > 0 ? { month: peakMonthEntry[0], minutes: peakMonthEntry[1] } : null;

			// Peak weekday calculation (0 = Sunday — the frontend formats it).
			const peakWeekdayEntry = maxBy([...weekdayTotals.entries()], ([, minutes]) => minutes);
			const peakDayOfWeek =
				peakWeekdayEntry && peakWeekdayEntry[1] > 0 ? { dayOfWeek: peakWeekdayEntry[0], minutes: peakWeekdayEntry[1] } : null;

			const longestMarathonMinutes = maxBy([...dayTotals.values()], (minutes) => minutes) ?? 0;

			const topMovies: TopWatchedMedia[] = moviesRaw.slice(0, WRAPPED_TOP_LIMIT).map((m) => toTopWatchedMedia(m));
			const topShows: TopWatchedMedia[] = showsRaw.slice(0, WRAPPED_TOP_LIMIT).map((s) => toTopWatchedMedia(s));

			const personality = getViewerPersonality(topGenres, totalMinutes, longestMarathonMinutes);

			return {
				year,
				totalMinutes,
				totalDays,
				titlesWatched: metadataMinutes.size,
				moviesWatchedCount: sumWatchCounts(moviesRaw),
				episodesWatchedCount: sumWatchCounts(showsRaw),
				topMovie: topMovies[0] ?? null,
				topShow: topShows[0] ?? null,
				topMovies,
				topShows,
				topGenres,
				topActors,
				peakMonth,
				peakDayOfWeek,
				longestMarathonMinutes,
				viewerPersonality: personality,
			};
		});
	},

	async isWatched(metadataId: string, profileId?: string): Promise<{ watched: boolean }> {
		return await runSafely(watchedHistoryService, "isWatched", async () => {
			assertProfileId(profileId);
			const watched = await watchedHistoryRepository.isWatched(profileId, metadataId);

			return { watched };
		});
	},

	async clear(profileId?: string): Promise<{ success: true }> {
		return await runSafely(watchedHistoryService, "clearHistory", async () => {
			assertProfileId(profileId);
			await watchedHistoryRepository.clearForProfile(profileId);
			invalidateProfileCaches(profileId);

			return { success: true };
		});
	},
};

/** Watched seconds as whole minutes. */
function toWatchedMinutes(durationSum: number): number {
	return Math.round(durationSum / 60);
}

/**
 * The rating rules a cached insight page was computed under. A policy change
 * produces a new key, so the old page expires by TTL instead of serving a title
 * the profile may no longer see.
 */
function ratingCacheFingerprint(policy: ContentRatingPolicyFilter | undefined): string {
	if (!policy) return "all-ratings";

	return `${policy.includeUnrated ? "with" : "without"}-unrated:${[...policy.allowedRatings].toSorted().join("|")}`;
}

function sumWatchCounts(rows: Array<{ watchCount: number }>): number {
	return rows.reduce((total, row) => total + row.watchCount, 0);
}

function sumMinutes(rows: Array<{ durationSum: number }>) {
	return rows.reduce((total, row) => total + toWatchedMinutes(row.durationSum), 0);
}

/** Rounded minutes per metadata id — shared by both insight aggregations. */
function accumulateMinutes(rows: Array<{ metadataId: string; durationSum: number }>): Map<string, number> {
	const totals = new Map<string, number>();
	for (const row of rows) {
		const prev = totals.get(row.metadataId) ?? 0;
		totals.set(row.metadataId, prev + toWatchedMinutes(row.durationSum));
	}

	return totals;
}

function aggregateMinutesByName(relations: Array<{ metadataId: string; name: string }>, minutes: Map<string, number>): Map<string, number> {
	const totals = new Map<string, number>();
	for (const r of relations) {
		const prev = totals.get(r.name) ?? 0;
		totals.set(r.name, prev + (minutes.get(r.metadataId) ?? 0));
	}

	return totals;
}

function topRelation(relations: Array<{ metadataId: string; name: string }>, minutes: Map<string, number>) {
	return topFromAggregated(aggregateMinutesByName(relations, minutes));
}

function topFromAggregated(aggregated: Map<string, number>) {
	const top = maxBy([...aggregated.entries()], ([, minutes]) => minutes);

	return top ? { name: top[0], minutes: top[1] } : null;
}

function computeGenresDistributionFromAggregated(aggregated: Map<string, number>, totalMinutes: number): GenreDistribution[] {
	const sorted = [...aggregated.entries()].toSorted((a, b) => b[1] - a[1]);

	return sorted.slice(0, 6).map(([name, mins]) => ({
		name,
		minutes: mins,
		percentage: totalMinutes > 0 ? Number(((mins / totalMinutes) * 100).toFixed(1)) : 0,
	}));
}

function computeRankedActors(relations: Array<{ metadataId: string; name: string }>, minutes: Map<string, number>) {
	const aggregated = aggregateMinutesByName(relations, minutes);
	const sorted = [...aggregated.entries()].toSorted((a, b) => b[1] - a[1]);

	return sorted.slice(0, 5).map(([name, mins]) => ({ name, minutes: mins }));
}

function activityByDay(rows: Array<{ day: string | null; durationSum: number }>, days: number, now: Date) {
	const totals = new Map<string, number>();
	for (const row of rows) {
		if (!row.day) continue;

		const prev = totals.get(row.day) ?? 0;
		totals.set(row.day, prev + toWatchedMinutes(row.durationSum));
	}

	return recentDayKeys(days, now).map((date) => ({ date, minutes: totals.get(date) ?? 0 }));
}

const BINGE_WATCHER_MINUTES = 360;
const CINEPHILE_MINUTES = 5000;

const GENRE_PERSONALITY_RULES: Array<{ genres: string[]; code: string; badge: string }> = [
	{ genres: ["sci-fi", "science"], code: "sci_fi_explorer", badge: "🚀" },
	{ genres: ["drama", "mystery", "crime", "thriller"], code: "mystery_connoisseur", badge: "🔍" },
	{ genres: ["action", "adventure"], code: "adrenaline_hunter", badge: "⚡" },
	{ genres: ["comedy", "animation"], code: "comedy_enthusiast", badge: "🍿" },
];

function getViewerPersonality(
	topGenres: GenreDistribution[],
	totalMinutes: number,
	marathonMinutes: number,
): { code: string; badge: string } {
	const topGenre = topGenres[0]?.name.toLowerCase() ?? "";

	if (marathonMinutes >= BINGE_WATCHER_MINUTES) {
		return { code: "binge_watcher", badge: "🏆" };
	}

	for (const rule of GENRE_PERSONALITY_RULES) {
		for (const g of rule.genres) {
			if (topGenre.includes(g)) return { code: rule.code, badge: rule.badge };
		}
	}

	if (totalMinutes > CINEPHILE_MINUTES) {
		return { code: "cinephile", badge: "🎬" };
	}

	return { code: "curious_viewer", badge: "✨" };
}
