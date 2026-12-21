import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import type { ContentRatingPolicyFilter } from "@/repositories/catalog/metadata-filters.utils";
import {
	findCardContentRatings,
	findMediaFileIdentityWithRating,
	type RatedCardKey,
} from "@/repositories/catalog/metadata/content-rating.reader";
import { findIdentitiesWithLibraryByIds } from "@/repositories/media/media-files/identities.reader";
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
 * The SQL-ready ceiling predicate for an already-resolved profile policy.
 * `undefined` means the profile is unrestricted, keeping queries byte-for-byte unchanged.
 */
export function toContentRatingPolicyFilter(
	policy: Pick<ResolvedProfilePolicy, "allowedRatings" | "includeUnrated">,
): ContentRatingPolicyFilter | undefined {
	if (policy.allowedRatings === null) return undefined;

	return { allowedRatings: [...policy.allowedRatings], includeUnrated: policy.includeUnrated };
}

/**
 * A SQL-ready predicate for catalog lists and facets. Returning `undefined` for
 * unrestricted profiles keeps their queries and counts byte-for-byte unchanged.
 */
export async function contentRatingPolicyForProfile(profileId: string | undefined): Promise<ContentRatingPolicyFilter | undefined> {
	return toContentRatingPolicyFilter(await resolveProfilePolicy(profileId));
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
export async function assertTitlesAllowedForProfile(
	profileId: string,
	metadataIds: readonly string[],
	tx?: DatabaseTransaction,
	titleVerdicts?: Map<string, boolean>,
): Promise<void> {
	if (metadataIds.length === 0) return;

	const policy = await resolveProfilePolicy(profileId);
	if (allowsAllContent(policy)) return;

	if (titleVerdicts) {
		const missing = unique(metadataIds.filter((id) => !titleVerdicts.has(id)));
		if (missing.length > 0) {
			const ratings = await findCardContentRatings(
				missing.map((id): RatedCardKey => ({ id, type: "movie" })),
				tx,
			);
			for (const metadataId of missing) titleVerdicts.set(metadataId, isRatingAllowed(ratings.get(metadataId), policy));
		}
		for (const metadataId of metadataIds) assertExists(titleVerdicts.get(metadataId) === true, "Metadata", metadataId);
		return;
	}

	const ratings = await findCardContentRatings(
		unique(metadataIds).map((id): RatedCardKey => ({ id, type: "movie" })),
		tx,
	);
	for (const metadataId of metadataIds) assertExists(isRatingAllowed(ratings.get(metadataId), policy), "Metadata", metadataId);
}

/**
 * One-title guard for a write that names a single title. A blocked title is
 * reported exactly as reads report it — as a title that does not exist for this
 * profile — so a write cannot confirm a title the reads would hide.
 */
export async function assertTitleAllowedForProfile(
	profileId: string,
	metadataId: string,
	titleVerdicts?: Map<string, boolean>,
): Promise<void> {
	await assertTitlesAllowedForProfile(profileId, [metadataId], undefined, titleVerdicts);
}

/**
 * Playback, downloads and subtitles of a file whose title the profile's ceiling hides are refused
 * as a file that does not exist, so a restricted profile cannot reach by file id what its lists omit.
 * An unrestricted profile returns before any file lookup. The identity and the rating are answered
 * by one joined statement, before any content read. A caller checking several files of one bulk
 * request may pass `titleVerdicts` to reuse each title's rating verdict within that request; that
 * path keeps its separate identity read because a known verdict skips the rating lookup.
 */
export async function assertMediaFileAllowedForProfile(
	profileId: string,
	mediaFileId: string,
	policy: Pick<ResolvedProfilePolicy, "allowedRatings" | "includeUnrated">,
	titleVerdicts?: Map<string, boolean>,
): Promise<void> {
	if (policy.allowedRatings === null) return;

	if (titleVerdicts) {
		const mediaFile = await mediaRepository.findIdentityWithLibrary(mediaFileId);
		assertFound(mediaFile, "MediaFile", mediaFileId);
		await assertTitleAllowedForProfile(profileId, mediaFile.metadataId, titleVerdicts);
		return;
	}

	const access = await findMediaFileIdentityWithRating(mediaFileId);
	assertFound(access, "MediaFile", mediaFileId);
	assertExists(isRatingAllowed(access.contentRating, policy), "Metadata", access.metadataId);
}

/**
 * The batched form of {@link assertMediaFileAllowedForProfile}: the refusal each
 * file earns, keyed by media file id, from one identity read and one ratings
 * read for the whole list instead of two reads per file. A missing file (or one
 * whose library is gone) is refused as a missing MediaFile and a title above
 * the ceiling as a missing Metadata, exactly as the one-file guard reports
 * them. An unrestricted profile refuses nothing and reads nothing.
 */
export async function mediaFileAccessRefusals(
	mediaFileIds: readonly string[],
	policy: Pick<ResolvedProfilePolicy, "allowedRatings" | "includeUnrated">,
): Promise<Map<string, DomainError>> {
	const refusals = new Map<string, DomainError>();
	if (policy.allowedRatings === null || mediaFileIds.length === 0) return refusals;

	const ids = unique(mediaFileIds);
	// The ratings read needs the metadata ids the identity read resolves.
	const identities = await findIdentitiesWithLibraryByIds(ids);
	const metadataIds = unique(identities.map((identity) => identity.metadataId));
	const ratings = await findCardContentRatings(metadataIds.map((id): RatedCardKey => ({ id, type: "movie" })));
	const metadataIdByFileId = new Map<string, string>();
	for (const identity of identities) metadataIdByFileId.set(identity.id, identity.metadataId);

	for (const mediaFileId of ids) {
		try {
			const metadataId = metadataIdByFileId.get(mediaFileId);
			assertFound(metadataId, "MediaFile", mediaFileId);
			assertExists(isRatingAllowed(ratings.get(metadataId), policy), "Metadata", metadataId);
		} catch (error) {
			if (error instanceof DomainError) refusals.set(mediaFileId, error);
			else throw error;
		}
	}

	return refusals;
}

/**
 * The route-level form of {@link assertMediaFileAllowedForProfile} for reads that carry only a profile id:
 * a request without a profile has no ceiling to apply. A caller that already resolved the policy
 * passes it in, so the same request does not resolve it twice.
 */
export async function assertMediaFileVisibleToProfile(
	profileId: string | undefined,
	mediaFileId: string,
	policy?: Pick<ResolvedProfilePolicy, "allowedRatings" | "includeUnrated">,
): Promise<void> {
	if (profileId === undefined) return;

	await assertMediaFileAllowedForProfile(profileId, mediaFileId, policy ?? (await resolveProfilePolicy(profileId)));
}

/**
 * A request that names no profile reads the catalog without any ceiling. That is fine for an account whose profiles are
 * all open, but on an account with a restricted or PIN-locked profile it would let a child skip the restriction by
 * leaving the profile out. Such an account must say which profile is reading. The fully-open verdict is
 * cached briefly (see `isOpenAccountCached`); a gated account is rechecked on every request.
 */
export async function assertViewerProfileKnown(userId: string, profileId: string | undefined): Promise<void> {
	if (profileId !== undefined) return;

	if (!(await profilesRepository.isOpenAccountCached(userId)))
		throw new DomainError("unauthorized", "Active profile required", { code: "auth.profile_required" });
}
