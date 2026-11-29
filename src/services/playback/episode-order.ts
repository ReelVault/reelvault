import { defaultOrderingFor, type EpisodeOrdering, normalizeEpisodeOrdering } from "@/config/playback-rules.config";

/** Fields an episode needs to take part in an ordering. */
export interface OrderableEpisode {
	id: string;
	seasonNumber?: number | null | undefined;
	episodeNumber?: number | null | undefined;
	absoluteNumber?: number | null | undefined;
}

interface OrderKey {
	seasonNumber: number;
	episodeNumber: number;
	absoluteNumber?: number | null | undefined;
}

/** Season/episode order, or absolute order with season/episode as the fallback for unnumbered episodes. */
export function compareEpisodes(left: OrderKey, right: OrderKey, useAbsolute: boolean): number {
	if (useAbsolute) {
		// Absolute (anime) ordering; episodes without a number sort last.
		const leftAbsolute = left.absoluteNumber ?? Number.MAX_SAFE_INTEGER;
		const rightAbsolute = right.absoluteNumber ?? Number.MAX_SAFE_INTEGER;
		if (leftAbsolute !== rightAbsolute) return leftAbsolute - rightAbsolute;
	}

	return left.seasonNumber - right.seasonNumber || left.episodeNumber - right.episodeNumber;
}

/** Episodes in the chosen order. A manual list puts its ids first, with the rest following in airing order. */
export function orderEpisodes<E extends OrderableEpisode>(episodes: readonly E[], ordering: EpisodeOrdering): E[] {
	const manualRank = ordering.mode === "manual" ? new Map(ordering.episodeIds.map((id, index) => [id, index])) : undefined;
	const useAbsolute = ordering.mode === "absolute";

	return episodes.toSorted((left, right) => {
		if (manualRank) {
			const leftRank = manualRank.get(left.id) ?? Number.MAX_SAFE_INTEGER;
			const rightRank = manualRank.get(right.id) ?? Number.MAX_SAFE_INTEGER;
			if (leftRank !== rightRank) return leftRank - rightRank;
		}

		return compareEpisodes(
			{
				seasonNumber: left.seasonNumber ?? 0,
				episodeNumber: left.episodeNumber ?? 0,
				absoluteNumber: left.absoluteNumber ?? null,
			},
			{
				seasonNumber: right.seasonNumber ?? 0,
				episodeNumber: right.episodeNumber ?? 0,
				absoluteNumber: right.absoluteNumber ?? null,
			},
			useAbsolute,
		);
	});
}

/** The profile's stored preference, or the title's existing numbering behavior when it has none. */
export function resolveEpisodeOrdering(
	orderings: Readonly<Record<string, EpisodeOrdering>>,
	metadataId: string,
	numberingMode?: string | null,
): EpisodeOrdering {
	const stored = orderings[metadataId];

	return stored ? normalizeEpisodeOrdering(stored) : defaultOrderingFor(numberingMode);
}

/** Full ordered id list of a series, including episodes outside a partial manual list. */
export function effectiveEpisodeOrder(rows: readonly OrderableEpisode[], ordering: EpisodeOrdering): string[] {
	return orderEpisodes(rows, ordering).map((row) => row.id);
}
