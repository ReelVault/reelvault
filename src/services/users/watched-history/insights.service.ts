import type { InsightsRange, ProfileInsights, WrappedInsights } from "@reelvault/sdk/common";

import type { ContentRatingPolicyFilter } from "@/repositories/catalog/content-rating.filters";
import { runInsights, runWrapped } from "@/repositories/users/watched-history/analytics-worker.runner";
import { toTopWatchedMedia } from "@/services/users/history/top-media.mapper";
import { profileInsightsCache, wrappedInsightsCache } from "@/services/users/profiles/cache-invalidation.cache";
import { contentRatingPolicyForProfile } from "@/services/users/ratings/content-rating.service";
import { assertProfileId } from "@/utils/errors/domain.errors";

export async function getInsights(range: InsightsRange, profileId?: string): Promise<ProfileInsights> {
	assertProfileId(profileId);
	const contentRatingPolicy = await contentRatingPolicyForProfile(profileId);
	// A policy change does not reach this cache, so the ceiling is part of the key:
	// a tightened policy computes a fresh page instead of serving the old one.
	const cacheKey = `${profileId}:insights:${range}:${ratingCacheFingerprint(contentRatingPolicy)}`;

	return await profileInsightsCache.getOrSet(cacheKey, async () => {
		const now = new Date();
		// The compute runs in a worker (own read-only connection) so a cache miss cannot hold the event loop.
		const computation = await runInsights({ profileId, range, now, contentRatingPolicy });

		return {
			...computation.page,
			topMovies: computation.topMovies.map((row) => toTopWatchedMedia(row)),
			topShows: computation.topShows.map((row) => toTopWatchedMedia(row)),
		};
	});
}

export async function getWrapped(year: number, profileId?: string): Promise<WrappedInsights> {
	assertProfileId(profileId);
	const contentRatingPolicy = await contentRatingPolicyForProfile(profileId);
	// Same rule as the insight page: the ceiling is part of the cache key.
	const cacheKey = `${profileId}:wrapped:${year}:${ratingCacheFingerprint(contentRatingPolicy)}`;

	return await wrappedInsightsCache.getOrSet(cacheKey, async () => {
		const computation = await runWrapped({ profileId, year, contentRatingPolicy });
		const topMovies = computation.topMovies.map((row) => toTopWatchedMedia(row));
		const topShows = computation.topShows.map((row) => toTopWatchedMedia(row));

		return { ...computation.page, topMovie: topMovies[0] ?? null, topShow: topShows[0] ?? null, topMovies, topShows };
	});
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
