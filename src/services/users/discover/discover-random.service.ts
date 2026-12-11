import { findRandomPick } from "@/repositories/users/discover/discover-random.reader";
import { CONTINUE_WATCHING_PROBE_LIMIT } from "@/services/playback/continue-watching/continue-watching.builder";
import { playbackProgressService } from "@/services/playback/progress/playback-progress.service";
import { allowsAllContent, resolveProfilePolicy } from "@/services/users/profiles/profile-policy.service";
import { contentRatingPolicyForProfile } from "@/services/users/ratings/content-rating.service";
import { allowedMetadataIdsForProfile } from "@/services/users/ratings/profile-rating.service";
import { throwIfAborted } from "@/utils/async/cancellation.utils";
import { assertProfileId, DomainError } from "@/utils/errors/domain.errors";

export interface RandomPickServiceQuery {
	type?: "movie" | "episode" | "any" | undefined;
	unwatched?: boolean | undefined;
	libraryId?: string | undefined;
	genreId?: string | undefined;
}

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
	const policy = await resolveProfilePolicy(profileId);
	const restricted = !allowsAllContent(policy);
	const result = await playbackProgressService.getContinueWatching(profileId, restricted ? CONTINUE_WATCHING_PROBE_LIMIT : limit, query);
	if (!restricted) return result;

	const allowed = await allowedMetadataIdsForProfile(
		profileId,
		result.data.map((item) => item.metadata.id),
		policy,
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
	// The ceiling is part of the SQL candidate set, so a pick is never drawn
	// from excluded titles. Unrestricted profiles send no rating predicate at all.
	const rating = await contentRatingPolicyForProfile(profileId);
	throwIfAborted(signal);
	const card = findRandomPick(
		{ type, libraryId: query.libraryId, genreId: query.genreId, unwatched, profileId, ...(rating ? { rating } : {}) },
		signal,
	);
	throwIfAborted(signal);

	if (card === null) throw noCandidates(type, unwatched);

	return cardResult(card, unwatched);
}
