import { findCardContentRatings, type RatedCardKey } from "@/repositories/metadata/kids-content.reader";
import { unique } from "@/utils/array.utils";
import { isRatingAllowedForKids } from "./kids-content.service";
import { type ProfilePolicy, resolveProfilePolicy } from "./profile-policy.service";

/**
 * Resolves the profile's ceiling once and returns the metadata ids that may be
 * read. Profile-scoped lists carry metadata ids but no rating column, so this
 * keeps the batched rating lookup in one place for all of them.
 */
export async function allowedMetadataIdsForProfile(
	profileId: string | undefined,
	metadataIds: readonly string[],
	policy?: ProfilePolicy,
): Promise<Set<string>> {
	const active = policy ?? (await resolveProfilePolicy(profileId));
	if (active.ceiling === "unrestricted" && active.includeUnrated) return new Set(metadataIds);
	if (metadataIds.length === 0) return new Set();

	const cards: RatedCardKey[] = unique(metadataIds).map((id) => ({ id, type: "movie" }));
	const ratings = await findCardContentRatings(cards);

	return new Set(
		cards.filter((card) => isRatingAllowedForKids(ratings.get(card.id), active.ceiling, active.includeUnrated)).map((card) => card.id),
	);
}

/** True when a profile needs its lists filtered before they are sliced. */
export async function isRestrictedProfile(profileId: string | undefined): Promise<boolean> {
	const policy = await resolveProfilePolicy(profileId);

	return policy.ceiling !== "unrestricted" || !policy.includeUnrated;
}
