import { findCardContentRatings, type RatedCardKey } from "@/repositories/catalog/metadata/content-rating.reader";
import type { ContentRatingPolicyFilter } from "@/repositories/catalog/metadata-filters.utils";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { allowsAllContent, type ResolvedProfilePolicy, resolveProfilePolicy } from "@/services/users/profiles/profile-policy.service";
import { unique } from "@/utils/array/array.utils";
import { assertExists, assertFound, DomainError } from "@/utils/errors/domain.errors";

export type RatingPredicate<T> = (item: T) => boolean;
/**
 * For an unrestricted profile the filter is the identity: it returns the input
 * array itself, so callers must not mutate the result (they slice or embed it).
 */
export type RatingFilter<T> = (items: T[]) => T[];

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
	const policy = await resolveProfilePolicy(profileId);
	if (allowsAllContent(policy)) return (items) => items;

	return (items) => items.filter((item) => isRatingAllowed(ratingOf(item), policy));
}

/**
 * Refuses the titles the profile's ceiling hides, for writes a read would filter.
 * The policy is resolved once for the whole call, and an unrestricted profile
 * returns before any rating lookup, so its writes stay unchanged.
 */
export async function assertTitlesAllowedForProfile(profileId: string, metadataIds: readonly string[]): Promise<void> {
	if (metadataIds.length === 0) return;

	const policy = await resolveProfilePolicy(profileId);
	if (allowsAllContent(policy)) return;

	const ratings = await findCardContentRatings(unique(metadataIds).map((id): RatedCardKey => ({ id, type: "movie" })));
	for (const metadataId of metadataIds) assertExists(isRatingAllowed(ratings.get(metadataId), policy), "Metadata", metadataId);
}

/**
 * One-title guard for a write that names a single title. A blocked title is
 * reported exactly as reads report it — as a title that does not exist for this
 * profile — so a write cannot confirm a title the reads would hide.
 */
export async function assertTitleAllowedForProfile(profileId: string, metadataId: string): Promise<void> {
	await assertTitlesAllowedForProfile(profileId, [metadataId]);
}

/**
 * Playback, downloads and subtitles of a file whose title the profile's ceiling hides are refused
 * as a file that does not exist, so a restricted profile cannot reach by file id what its lists omit.
 * An unrestricted profile returns before any file lookup.
 */
export async function assertMediaFileAllowedForProfile(
	profileId: string,
	mediaFileId: string,
	policy: Pick<ResolvedProfilePolicy, "allowedRatings" | "includeUnrated">,
): Promise<void> {
	if (policy.allowedRatings === null) return;

	const mediaFile = await mediaRepository.findIdentityWithLibrary(mediaFileId);
	assertFound(mediaFile, "MediaFile", mediaFileId);
	await assertTitleAllowedForProfile(profileId, mediaFile.metadataId);
}

/**
 * The route-level form of {@link assertMediaFileAllowedForProfile} for reads that carry only a profile id:
 * a request without a profile has no ceiling to apply.
 */
export async function assertMediaFileVisibleToProfile(profileId: string | undefined, mediaFileId: string): Promise<void> {
	if (profileId === undefined) return;

	await assertMediaFileAllowedForProfile(profileId, mediaFileId, await resolveProfilePolicy(profileId));
}

/**
 * A request that names no profile reads the catalog without any ceiling. That is fine for an account whose profiles are
 * all open, but on an account with a restricted or PIN-locked profile it would let a child skip the restriction by
 * leaving the profile out. Such an account must say which profile is reading.
 */
export async function assertViewerProfileKnown(userId: string, profileId: string | undefined): Promise<void> {
	if (profileId !== undefined) return;

	const profiles = await profilesRepository.findByUserId(userId);
	if (profiles.some((profile) => profile.policyId !== null || profile.pin !== null))
		throw new DomainError("unauthorized", "Active profile required", { code: "auth.profile_required" });
}

/**
 * Drops the titles the profile's ceiling hides from a result a search already ranked.
 * For an unrestricted profile (or an empty result) the input array itself is returned,
 * so callers must not mutate it.
 */
export async function filterTitlesForProfile<T extends { id: string }>(profileId: string | undefined, titles: T[]): Promise<T[]> {
	const policy = await resolveProfilePolicy(profileId);
	if (allowsAllContent(policy) || titles.length === 0) return titles;

	const ratings = await findCardContentRatings(titles.map((title): RatedCardKey => ({ id: title.id, type: "movie" })));

	return titles.filter((title) => isRatingAllowed(ratings.get(title.id), policy));
}
