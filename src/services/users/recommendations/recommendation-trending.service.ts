import type { LocalMetadataCard } from "@/repositories/catalog/metadata-relations/relations.types";
import { toMap } from "@/utils/array/array.utils";

/** Trending window: how many days back to count server-wide play activity. */
export const TRENDING_DAYS = 14;

/** Max candidates fetched from the server for global trending. */
export const TRENDING_CANDIDATE_LIMIT = 100;

export interface TrendingScore {
	item: LocalMetadataCard;
	score: number;
}

/**
 * Highest `limit` items by descending score, ties keeping the earliest item
 * first — the same order a stable descending sort then slice produces,
 * without ordering the items past the cut.
 */
function takeTopByScore<T>(items: readonly T[], limit: number, scoreOf: (item: T) => number): T[] {
	if (!(limit > 0)) return [];

	const cap = Math.floor(limit);
	const best: T[] = [];
	for (const item of items) {
		const score = scoreOf(item);
		let insertAt = best.length;
		while (insertAt > 0) {
			const previous = best[insertAt - 1];
			if (previous === undefined || scoreOf(previous) >= score) break;

			insertAt--;
		}

		if (best.length >= cap && insertAt === best.length) continue;

		best.splice(insertAt, 0, item);
		if (best.length > cap) best.pop();
	}

	return best;
}

/**
 * Trending = items with high server-wide play activity in the last
 * `TRENDING_DAYS` days, scored as playCount (normalised) × 0.6 + popularity
 * (normalised) × 0.4. Falls back to popularity-sorted recentlyAdded when the
 * server has no watch data yet. Viewer-independent by design: recommendations
 * are profile-scoped, trending is the "what is hot here" row. The caller hydrates
 * every activity id in its catalog batch; this scoring pass makes no reads.
 *
 * The scored shape is what the `trending.rank` operation sees; plugins can
 * reorder or rescale it but cannot introduce titles the core did not score.
 */
export function scoreTrending(
	activityRows: Array<{ metadataId: string | null; playCount: number }>,
	recentlyAdded: LocalMetadataCard[],
	limit: number,
	knownMap: Map<string, LocalMetadataCard>,
): TrendingScore[] {
	const validActivity = activityRows.filter((row): row is { metadataId: string; playCount: number } => Boolean(row.metadataId));

	if (validActivity.length === 0) {
		return takeTopByScore(recentlyAdded, limit, (item) => item.popularity).map((item) => ({ item, score: item.popularity }));
	}

	const trendingIds = validActivity.map((row) => row.metadataId);

	let maxPlayCount = 0;
	let maxPopularity = 0;
	for (const row of validActivity) {
		if (row.playCount > maxPlayCount) maxPlayCount = row.playCount;

		const popularity = knownMap.get(row.metadataId)?.popularity ?? 0;
		if (popularity > maxPopularity) maxPopularity = popularity;
	}

	const activityByMetadataId = toMap(
		validActivity,
		(row) => row.metadataId,
		(row) => row.playCount,
	);
	const scored: Array<{ item: LocalMetadataCard; score: number }> = [];

	for (const id of trendingIds) {
		const item = knownMap.get(id);
		if (!item) continue;

		const normalizedPlay = maxPlayCount > 0 ? (activityByMetadataId.get(id) ?? 0) / maxPlayCount : 0;
		const normalizedPopularity = maxPopularity > 0 ? item.popularity / maxPopularity : 0;
		scored.push({ item, score: normalizedPlay * 0.6 + normalizedPopularity * 0.4 });
	}

	return takeTopByScore(scored, limit, (entry) => entry.score);
}
