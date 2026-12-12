import { defaultOrderingFor, type EpisodeOrdering, normalizeEpisodeOrdering } from "@/config/playback-rules.config";

/** Fields an episode needs to take part in an ordering. */
export interface OrderableEpisode {
	id: string;
	seasonNumber?: number | null | undefined;
	episodeNumber?: number | null | undefined;
	absoluteNumber?: number | null | undefined;
}

function compareWithSeasonNumbers(
	left: OrderableEpisode,
	right: OrderableEpisode,
	leftSeasonNumber: number,
	rightSeasonNumber: number,
	useAbsolute: boolean,
): number {
	if (useAbsolute) {
		// Absolute (anime) ordering; episodes without a number sort last.
		const leftAbsolute = left.absoluteNumber ?? Number.MAX_SAFE_INTEGER;
		const rightAbsolute = right.absoluteNumber ?? Number.MAX_SAFE_INTEGER;
		if (leftAbsolute !== rightAbsolute) return leftAbsolute - rightAbsolute;
	}

	return leftSeasonNumber - rightSeasonNumber || (left.episodeNumber ?? 0) - (right.episodeNumber ?? 0);
}

/** Season/episode order, or absolute order with season/episode as the fallback for unnumbered episodes. */
export function compareEpisodes(left: OrderableEpisode, right: OrderableEpisode, useAbsolute: boolean): number {
	return compareWithSeasonNumbers(left, right, left.seasonNumber ?? 0, right.seasonNumber ?? 0, useAbsolute);
}

/**
 * Episodes in the chosen order. A manual list puts its ids first, with the rest following in airing order.
 * `seasonNumbers`, when aligned by index with `episodes`, supplies the season for rows that carry none.
 */
export function orderEpisodes<E extends OrderableEpisode>(
	episodes: readonly E[],
	ordering: EpisodeOrdering,
	seasonNumbers?: readonly number[],
): E[] {
	let manualRank: Map<string, number> | undefined;
	if (ordering.mode === "manual") {
		manualRank = new Map();
		for (let index = 0; index < ordering.episodeIds.length; index++) {
			const episodeId = ordering.episodeIds[index];
			if (episodeId !== undefined) manualRank.set(episodeId, index);
		}
	}
	const useAbsolute = ordering.mode === "absolute";

	if (seasonNumbers && seasonNumbers.length === episodes.length) {
		const indexes = episodes.map((_episode, index) => index);

		indexes.sort((leftIndex, rightIndex) => {
			const left = episodes[leftIndex];
			const right = episodes[rightIndex];
			if (!(left && right)) return 0;
			if (manualRank) {
				const leftRank = manualRank.get(left.id) ?? Number.MAX_SAFE_INTEGER;
				const rightRank = manualRank.get(right.id) ?? Number.MAX_SAFE_INTEGER;
				if (leftRank !== rightRank) return leftRank - rightRank;
			}

			return compareWithSeasonNumbers(left, right, seasonNumbers[leftIndex] ?? 0, seasonNumbers[rightIndex] ?? 0, useAbsolute);
		});

		const ordered: E[] = [];
		for (const index of indexes) {
			const episode = episodes[index];
			if (episode) ordered.push(episode);
		}

		return ordered;
	}

	return episodes.toSorted((left, right) => {
		if (manualRank) {
			const leftRank = manualRank.get(left.id) ?? Number.MAX_SAFE_INTEGER;
			const rightRank = manualRank.get(right.id) ?? Number.MAX_SAFE_INTEGER;
			if (leftRank !== rightRank) return leftRank - rightRank;
		}

		return compareEpisodes(left, right, useAbsolute);
	});
}

/** Normalized order per stored object; a replaced stored object misses and recomputes. */
const normalizedByStored = new WeakMap<EpisodeOrdering, EpisodeOrdering>();

/** The profile's stored preference, or the title's existing numbering behavior when it has none. */
export function resolveEpisodeOrdering(
	orderings: Readonly<Record<string, EpisodeOrdering>>,
	metadataId: string,
	numberingMode?: string | null,
): EpisodeOrdering {
	const stored = orderings[metadataId];
	if (!stored) return defaultOrderingFor(numberingMode);

	let normalized = normalizedByStored.get(stored);
	if (!normalized) {
		normalized = normalizeEpisodeOrdering(stored);
		Object.freeze(normalized.episodeIds);
		Object.freeze(normalized);
		normalizedByStored.set(stored, normalized);
	}

	return normalized;
}

/** Full ordered id list of a series, including episodes outside a partial manual list. */
export function effectiveEpisodeOrder(rows: readonly OrderableEpisode[], ordering: EpisodeOrdering): string[] {
	return orderEpisodes(rows, ordering).map((row) => row.id);
}
