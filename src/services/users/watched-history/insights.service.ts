import type { GenreDistribution, InsightsRange, ProfileInsights, TopWatchedMedia, WrappedInsights } from "@reelvault/sdk/common";

import { DAY } from "@/config/server/server.constants";
import type { ContentRatingPolicyFilter } from "@/repositories/catalog/metadata-filters.utils";
import { buildHourlyHeatmap, recentDayKeys } from "@/repositories/users/analytics.utils";
import type { InsightAggregate } from "@/repositories/users/watched-history/insights.reader";
import { watchedHistoryRepository } from "@/repositories/users/watched-history/watched-history.repository";
import { toTopWatchedMedia } from "@/services/users/history/top-media.mapper";
import { profileInsightsCache, wrappedInsightsCache } from "@/services/users/profiles/cache-invalidation.cache";
import { contentRatingPolicyForProfile } from "@/services/users/ratings/content-rating.service";
import { maxBy, topBy } from "@/utils/array/array.utils";
import { assertProfileId } from "@/utils/errors/domain.errors";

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

export async function getInsights(range: InsightsRange, profileId?: string): Promise<ProfileInsights> {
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
}

export async function getWrapped(year: number, profileId?: string): Promise<WrappedInsights> {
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
}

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
	let top: [string, number] | undefined;
	let topMinutes = Number.NEGATIVE_INFINITY;

	for (const [name, minutes] of aggregated) {
		if (!top || minutes > topMinutes) {
			top = [name, minutes];
			topMinutes = minutes;
		}
	}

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
	const ranked = topBy(aggregated.entries(), 5, ([, mins]) => mins);

	return ranked.map(([name, mins]) => ({ name, minutes: mins }));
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
