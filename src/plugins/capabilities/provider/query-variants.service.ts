import { systemSettingsStore } from "@/config/system-settings.store";
import { generateQueryVariants } from "@/utils/media/media-match/query-variants.utils";
import { pickBestMatchFromScored } from "@/utils/media/media-match/ranking.utils";
import { type MatchCandidate, prepareTitleCached, type ScoredCandidate, scoreCandidate } from "@/utils/media/media-match/score.matcher";

export type SearchCandidate = MatchCandidate & { externalId: string };

/**
 * Queries a provider with several phrasings of the title (see generateQueryVariants) and merges
 * the results by externalId, stopping early once a confident match is already found so ambiguous
 * titles get the extra lookups while clear-cut ones don't pay for them.
 */
export async function searchWithVariants<T extends SearchCandidate>(
	searchOne: (query: string) => Promise<T[] | null | undefined>,
	title: string,
	year: number | undefined,
): Promise<T[]> {
	const merged = new Map<string, T>();
	// Title, year and candidate fields never change during this call, so a score
	// computed when a candidate first appears stays valid for every later pass.
	const scored = new Map<string, ScoredCandidate<T>>();
	const query = prepareTitleCached(title);
	for (const variant of generateQueryVariants(title)) {
		const results = await searchOne(variant);
		for (const result of results ?? []) {
			if (!merged.has(result.externalId)) {
				merged.set(result.externalId, result);
				scored.set(result.externalId, scoreCandidate(query, result, year));
			}
		}

		const best = pickBestMatchFromScored(scored.values(), systemSettingsStore.get("metadata.minMatchScore"));
		if (best && best.score >= 0.88) break;
	}

	return [...merged.values()];
}
