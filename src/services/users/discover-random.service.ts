import { findRandomPick } from "@/repositories/discover-random.reader";
import { throwIfAborted } from "@/utils/cancellation.utils";
import { assertProfileId, DomainError } from "@/utils/domain.errors";

export interface RandomPickServiceQuery {
	type?: "movie" | "episode" | "any" | undefined;
	unwatched?: boolean | undefined;
	libraryId?: string | undefined;
	genreId?: string | undefined;
}

export function pickRandom(query: RandomPickServiceQuery, profileId: string | undefined, signal?: AbortSignal) {
	assertProfileId(profileId);
	throwIfAborted(signal);

	const type = query.type ?? "any";
	const unwatched = query.unwatched ?? false;
	const card = findRandomPick({ type, libraryId: query.libraryId, genreId: query.genreId, unwatched, profileId }, signal);

	throwIfAborted(signal);

	if (card === null) {
		throw new DomainError("not_found", "No random pick available", {
			code: "discover.random.no_candidates",
			params: { type, unwatched },
		});
	}

	const reason: "unwatched" | "random" = unwatched ? "unwatched" : "random";

	return { ...card, reason, source: "library" as const };
}
