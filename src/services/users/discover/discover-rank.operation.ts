import { pluginOperationBus } from "@/system/extensions/plugin.operations";

interface RankItem {
	metadataId: string;
	score: number;
}

interface RankInput {
	items: RankItem[];
}

/** A core-produced item paired with the score the pipeline gave it. */
export interface RankCandidate<T> extends RankItem {
	item: T;
}

export interface RankedCandidate<T> {
	item: T;
	score: number;
}

/**
 * Applies a plugin ranking result to a core-produced list. Handlers may reorder
 * and rescale items, but an id the core did not produce cannot enter the result
 * and a repeated id cannot occupy two slots: only the call site knows which
 * titles are actually visible to this viewer.
 */
async function applyRanking<T>(
	entries: ReadonlyArray<RankCandidate<T>>,
	run: (items: RankItem[]) => Promise<RankItem[]>,
): Promise<Array<RankedCandidate<T>>> {
	const known = new Map(entries.map((entry) => [entry.metadataId, entry]));
	const ranked = await run(entries.map(({ metadataId, score }) => ({ metadataId, score })));
	const seen = new Set<string>();
	const result: Array<RankedCandidate<T>> = [];

	for (const candidate of ranked) {
		if (seen.has(candidate.metadataId)) continue;

		const entry = known.get(candidate.metadataId);
		if (!entry) continue;

		seen.add(candidate.metadataId);
		result.push({ item: entry.item, score: candidate.score });
	}

	return result;
}

// Execute for both rank operations: returns its input untouched. It must
// never mutate the input, because when the before chain echoes it the bus
// reuses that frozen input for the after phase without re-cloning it.
function identityRank<TInput extends RankInput>(input: TInput): Promise<TInput> {
	return Promise.resolve(input);
}

/**
 * The no-handler result of `applyRanking` without building its known-items
 * map, the stripped copy or the bus round-trip: core order, and a repeated
 * id keeps its first slot and score with the last entry's item, exactly as
 * the map-plus-seen loop resolves it against the identity result.
 */
function rankDirectly<T>(entries: ReadonlyArray<RankCandidate<T>>): Array<RankedCandidate<T>> {
	const byId = new Map<string, RankedCandidate<T>>();
	const result: Array<RankedCandidate<T>> = [];

	for (const entry of entries) {
		const existing = byId.get(entry.metadataId);
		if (existing) {
			existing.item = entry.item;
			continue;
		}

		const ranked: RankedCandidate<T> = { item: entry.item, score: entry.score };
		byId.set(entry.metadataId, ranked);
		result.push(ranked);
	}

	return result;
}

/** Runs the `recommendations.rank` seam on one profile's scored slate. */
export async function rankRecommendations<T>(
	entries: ReadonlyArray<RankCandidate<T>>,
	profileId: string,
): Promise<Array<RankedCandidate<T>>> {
	if (!pluginOperationBus.has("recommendations.rank")) return rankDirectly(entries);

	const ranked = await applyRanking(entries, async (items) => {
		const output = await pluginOperationBus.run("recommendations.rank", { profileId, items }, identityRank);

		return output.items;
	});

	return ranked;
}

/** Runs the `trending.rank` seam on the server-wide scored list. */
export async function rankTrending<T>(entries: ReadonlyArray<RankCandidate<T>>): Promise<Array<RankedCandidate<T>>> {
	if (!pluginOperationBus.has("trending.rank")) return rankDirectly(entries);

	return await applyRanking(entries, async (items) => {
		const output = await pluginOperationBus.run("trending.rank", { items }, identityRank);

		return output.items;
	});
}
