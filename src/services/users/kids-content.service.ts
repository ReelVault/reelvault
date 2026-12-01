import { serverConfig } from "@/config/server/server.config";
import type { ContentRatingPolicyFilter } from "@/repositories/metadata-filters.utils";
import { profilesRepository } from "@/repositories/profiles.repository";
import { type RatingCeiling, resolveProfilePolicy } from "./profile-policy.service";

/**
 * Coarse MPAA/TV ordering used for the server-wide Kids ceiling. Two scales
 * share the rank table: a title is allowed when its own rank is at or below
 * the ceiling. A rating outside this table is never assumed safe.
 */
const RATING_RANK: Readonly<Record<string, number>> = Object.freeze({
	G: 0,
	PG: 1,
	"PG-13": 2,
	R: 3,
	"NC-17": 4,
	"TV-Y": 0,
	"TV-Y7": 1,
	"TV-G": 0,
	"TV-PG": 1,
	"TV-14": 2,
	"TV-MA": 4,
});

/** Every title rating the server knows, so the SQL predicate matches the in-memory decision. */
export const CONTENT_RATING_VALUES = Object.keys(RATING_RANK);

export type KidsContentRating = RatingCeiling;
export type KidsRatingPredicate<T> = (item: T) => boolean;
export type KidsRatingFilter<T> = (items: readonly T[]) => T[];

/** Pure decision so the vocabulary is testable with literal ratings. */
export function isRatingAllowedForKids(rating: string | null | undefined, ceiling: KidsContentRating, includeUnrated: boolean): boolean {
	if (ceiling === "unrestricted") return true;

	const value = typeof rating === "string" ? rating.trim() : "";
	if (value.length === 0) return includeUnrated;

	const rank = RATING_RANK[value];
	const max = RATING_RANK[ceiling];
	if (rank === undefined || max === undefined) return false;

	return rank <= max;
}

/**
 * A SQL-ready predicate for catalog lists and facets. Returning `undefined` for
 * unrestricted profiles keeps their queries and counts byte-for-byte unchanged.
 */
export async function contentRatingPolicyForProfile(profileId: string | undefined): Promise<ContentRatingPolicyFilter | undefined> {
	const policy = await resolveProfilePolicy(profileId);
	if (policy.ceiling === "unrestricted") return undefined;

	return {
		allowedRatings: CONTENT_RATING_VALUES.filter((rating) => isRatingAllowedForKids(rating, policy.ceiling, policy.includeUnrated)),
		includeUnrated: policy.includeUnrated,
	};
}

/** One snapshot of the server-wide policy per request. */
export function currentKidsRatingPolicy(): { ceiling: KidsContentRating; includeUnrated: boolean } {
	return {
		ceiling: serverConfig.profiles.kids.maxContentRating,
		includeUnrated: serverConfig.profiles.kids.includeUnrated,
	};
}

/** The active profile id comes from the authenticated session, never from query parameters. */
export async function isKidsProfile(profileId: string | undefined): Promise<boolean> {
	if (!profileId) return false;

	const profile = await profilesRepository.findByPrimaryId({ primaryId: profileId });

	return profile?.kids === true;
}

/**
 * One profile lookup, then a reusable filter for every list a request serves.
 * Adult profiles keep the incoming order and contents unchanged.
 */
export async function ratingPredicateForProfile<T>(
	profileId: string | undefined,
	ratingOf: (item: T) => string | null | undefined,
): Promise<KidsRatingPredicate<T>> {
	const policy = await resolveProfilePolicy(profileId);
	if (policy.ceiling === "unrestricted" && policy.includeUnrated) return () => true;

	return (item) => isRatingAllowedForKids(ratingOf(item), policy.ceiling, policy.includeUnrated);
}

export async function ratingFilterForProfile<T>(
	profileId: string | undefined,
	ratingOf: (item: T) => string | null | undefined,
): Promise<KidsRatingFilter<T>> {
	const allowed = await ratingPredicateForProfile(profileId, ratingOf);

	return (items) => items.filter((item) => allowed(item));
}
