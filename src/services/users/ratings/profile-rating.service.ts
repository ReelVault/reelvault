import { findCardContentRatings, type RatedCardKey } from "@/repositories/catalog/metadata/content-rating.reader";
import { allowsAllContent, type ResolvedProfilePolicy, resolveProfilePolicy } from "@/services/users/profiles/profile-policy.service";
import { unique } from "@/utils/array/array.utils";

import { isRatingAllowed } from "./content-rating.service";

/**
 * Resolves the profile's ceiling once and returns the metadata ids that may be
 * read. Profile-scoped lists carry metadata ids but no rating column, so this
 * keeps the batched rating lookup in one place for all of them.
 */
export async function allowedMetadataIdsForProfile(
	profileId: string | undefined,
	metadataIds: readonly string[],
	policy?: ResolvedProfilePolicy,
	titleVerdicts?: Map<string, boolean>,
): Promise<Set<string>> {
	const active = policy ?? (await resolveProfilePolicy(profileId));
	if (allowsAllContent(active)) return new Set(metadataIds);
	if (metadataIds.length === 0) return new Set();

	const uniqueIds = unique(metadataIds);
	if (!titleVerdicts) {
		const cards: RatedCardKey[] = uniqueIds.map((id) => ({ id, type: "movie" }));
		const ratings = await findCardContentRatings(cards);

		return new Set(cards.filter((card) => isRatingAllowed(ratings.get(card.id), active)).map((card) => card.id));
	}

	const missing = uniqueIds.filter((id) => !titleVerdicts.has(id));
	if (missing.length > 0) {
		const cards: RatedCardKey[] = missing.map((id) => ({ id, type: "movie" }));
		const ratings = await findCardContentRatings(cards);
		for (const card of cards) titleVerdicts.set(card.id, isRatingAllowed(ratings.get(card.id), active));
	}
	const allowed = new Set<string>();
	for (const id of uniqueIds) {
		if (titleVerdicts.get(id) === true) allowed.add(id);
	}

	return allowed;
}
