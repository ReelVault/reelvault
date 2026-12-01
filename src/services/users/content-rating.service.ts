import type { ContentRatingPolicyFilter } from "@/repositories/metadata-filters.utils";
import { allowsAllContent, type ResolvedProfilePolicy, resolveProfilePolicy } from "./profile-policy.service";

export type RatingPredicate<T> = (item: T) => boolean;
export type RatingFilter<T> = (items: readonly T[]) => T[];

/**
 * Pure decision, mirrored by the SQL predicate: a title passes when its trimmed
 * rating is on the policy's list, or when it has no rating and the policy keeps
 * unrated titles. A policy without a list allows everything.
 */
export function isRatingAllowed(
	rating: string | null | undefined,
	policy: Pick<ResolvedProfilePolicy, "allowedRatings" | "includeUnrated">,
): boolean {
	if (policy.allowedRatings === null) return true;

	const value = typeof rating === "string" ? rating.trim() : "";
	if (value.length === 0) return policy.includeUnrated;

	return policy.allowedRatings.has(value);
}

/**
 * A SQL-ready predicate for catalog lists and facets. Returning `undefined` for
 * unrestricted profiles keeps their queries and counts byte-for-byte unchanged.
 */
export async function contentRatingPolicyForProfile(profileId: string | undefined): Promise<ContentRatingPolicyFilter | undefined> {
	const policy = await resolveProfilePolicy(profileId);
	if (policy.allowedRatings === null) return undefined;

	return { allowedRatings: [...policy.allowedRatings], includeUnrated: policy.includeUnrated };
}

/**
 * One profile lookup, then a reusable filter for every list a request serves.
 * Unrestricted profiles keep the incoming order and contents unchanged.
 */
export async function ratingPredicateForProfile<T>(
	profileId: string | undefined,
	ratingOf: (item: T) => string | null | undefined,
): Promise<RatingPredicate<T>> {
	const policy = await resolveProfilePolicy(profileId);
	if (allowsAllContent(policy)) return () => true;

	return (item) => isRatingAllowed(ratingOf(item), policy);
}

export async function ratingFilterForProfile<T>(
	profileId: string | undefined,
	ratingOf: (item: T) => string | null | undefined,
): Promise<RatingFilter<T>> {
	const allowed = await ratingPredicateForProfile(profileId, ratingOf);

	return (items) => items.filter((item) => allowed(item));
}
