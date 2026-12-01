import { findRandomPick } from "@/repositories/discover-random.reader";
import { findCardContentRatings } from "@/repositories/metadata/kids-content.reader";
import { CONTINUE_WATCHING_PROBE_LIMIT } from "@/services/playback/continue-watching.builder";
import { playbackProgressService } from "@/services/playback/playback-progress.service";
import { throwIfAborted } from "@/utils/cancellation.utils";
import { assertProfileId, DomainError } from "@/utils/domain.errors";
import { isRatingAllowedForKids } from "./kids-content.service";
import { resolveProfilePolicy } from "./profile-policy.service";
import { allowedMetadataIdsForProfile, isRestrictedProfile } from "./profile-rating.service";

export interface RandomPickServiceQuery {
	type?: "movie" | "episode" | "any" | undefined;
	unwatched?: boolean | undefined;
	libraryId?: string | undefined;
	genreId?: string | undefined;
}

/**
 * A bounded number of picks: the random reader does not know about ratings, so
 * a restricted profile rejects excluded cards and asks for another one.
 */
const MAX_RANDOM_PICKS = 8;

function noCandidates(type: "movie" | "episode" | "any", unwatched: boolean): DomainError {
	return new DomainError("not_found", "No random pick available", {
		code: "discover.random.no_candidates",
		params: { type, unwatched },
	});
}

function cardResult(card: NonNullable<ReturnType<typeof findRandomPick>>, unwatched: boolean) {
	const reason: "unwatched" | "random" = unwatched ? "unwatched" : "random";

	return { ...card, reason, source: "library" as const };
}

/**
 * Continue Watching reads more candidates than the client asked for when a
 * profile is restricted, so excluded titles cannot take a slot in the page.
 */
export async function continueWatchingForProfile(
	profileId: string,
	limit: number | undefined,
	query: Parameters<typeof playbackProgressService.getContinueWatching>[2],
) {
	const restricted = await isRestrictedProfile(profileId);
	const result = await playbackProgressService.getContinueWatching(profileId, restricted ? CONTINUE_WATCHING_PROBE_LIMIT : limit, query);
	if (!restricted) return result;

	const allowed = await allowedMetadataIdsForProfile(
		profileId,
		result.data.map((item) => item.metadata.id),
	);

	return { data: result.data.filter((item) => allowed.has(item.metadata.id)).slice(0, limit ?? 12) };
}

export async function pickRandom(
	query: RandomPickServiceQuery,
	profileId: string | undefined,
	signal?: AbortSignal,
): Promise<ReturnType<typeof cardResult>> {
	assertProfileId(profileId);
	throwIfAborted(signal);

	const type = query.type ?? "any";
	const unwatched = query.unwatched ?? false;
	const readersQuery = { type, libraryId: query.libraryId, genreId: query.genreId, unwatched, profileId };

	const policy = await resolveProfilePolicy(profileId);
	throwIfAborted(signal);

	// Unrestricted profiles keep the original single read, unchanged.
	if (policy.ceiling === "unrestricted" && policy.includeUnrated) {
		const card = findRandomPick(readersQuery, signal);
		throwIfAborted(signal);

		if (card === null) throw noCandidates(type, unwatched);

		return cardResult(card, unwatched);
	}

	for (let attempt = 0; attempt < MAX_RANDOM_PICKS; attempt++) {
		throwIfAborted(signal);

		const card = findRandomPick(readersQuery, signal);
		throwIfAborted(signal);
		if (card === null) throw noCandidates(type, unwatched);

		const ratings = await findCardContentRatings([card]);
		throwIfAborted(signal);
		if (isRatingAllowedForKids(ratings.get(card.id), policy.ceiling, policy.includeUnrated)) {
			return cardResult(card, unwatched);
		}
	}

	throw noCandidates(type, unwatched);
}
