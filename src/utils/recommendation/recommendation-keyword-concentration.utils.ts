import type { RecommendationKeywordConcentrationView } from "./recommendation-feature.utils";

const KEYWORD_KEY_PREFIX = "keyword\u0000";

/** The interned parallel arrays behind a keyword-concentration value; the constructor's inverse. */
export interface RecommendationKeywordConcentrationParts {
	ids: readonly string[];
	concentrations: Float64Array;
	sortedIndex: Uint32Array;
}

/**
 * Keyword genre concentrations interned as parallel arrays: one retained bare
 * keyword id per entry, the concentration in a `Float64Array` and a sorted
 * index of positions for binary-search lookups, instead of a `Map` keyed by a
 * freshly allocated `keyword\0id` string per keyword. Ids stay in insertion
 * order, so iteration (and the snapshot encode built on it) keeps the order
 * the census produced them in; lookups probe through the sorted index.
 */
export class RecommendationKeywordConcentration implements RecommendationKeywordConcentrationView {
	readonly size: number;
	readonly [Symbol.toStringTag] = "RecommendationKeywordConcentration";
	private readonly ids: readonly string[];
	private readonly concentrations: Float64Array;
	private readonly sortedIndex: Uint32Array;

	constructor(ids: readonly string[], concentrations: Float64Array, sortedIndex: Uint32Array) {
		this.ids = ids;
		this.concentrations = concentrations;
		this.sortedIndex = sortedIndex;
		this.size = ids.length;
	}

	get(key: string): number | undefined {
		if (!key.startsWith(KEYWORD_KEY_PREFIX)) return undefined;

		const id = key.slice(KEYWORD_KEY_PREFIX.length);
		let low = 0;
		let high = this.size - 1;
		while (low <= high) {
			const middle = (low + high) >> 1;
			const position = this.sortedIndex[middle] ?? 0;
			const middleId = this.ids[position] ?? "";
			if (middleId < id) {
				low = middle + 1;
				continue;
			}
			if (middleId > id) {
				high = middle - 1;
				continue;
			}

			return this.concentrations[position];
		}

		return undefined;
	}

	has(key: string): boolean {
		return this.get(key) !== undefined;
	}

	*entries(): IterableIterator<[string, number]> {
		for (let index = 0; index < this.size; index += 1) {
			yield [`${KEYWORD_KEY_PREFIX}${this.ids[index] ?? ""}`, this.concentrations[index] ?? 0];
		}
	}

	*keys(): IterableIterator<string> {
		for (const [key] of this.entries()) yield key;
	}

	*values(): IterableIterator<number> {
		for (const [, value] of this.entries()) yield value;
	}

	forEach(callbackfn: (value: number, key: string, map: RecommendationKeywordConcentrationView) => void, thisArg?: unknown): void {
		const callback = thisArg === undefined ? callbackfn : callbackfn.bind(thisArg);
		for (const [key, value] of this.entries()) callback(value, key, this);
	}

	[Symbol.iterator](): IterableIterator<[string, number]> {
		return this.entries();
	}

	/** The interned arrays, for a consumer that rebuilds the value elsewhere (a worker reply). */
	toParts(): RecommendationKeywordConcentrationParts {
		return { ids: this.ids, concentrations: this.concentrations, sortedIndex: this.sortedIndex };
	}
}

/**
 * Accumulates keyword concentrations by bare keyword id in plain arrays, so
 * building never pays for a transient hash map of the same strings. Duplicate
 * adds keep the position of the first add and the value of the last, matching
 * the `Map.set` folds this replaces; `build` freezes the parallel arrays.
 */
export class RecommendationKeywordConcentrationBuilder {
	private readonly ids: string[] = [];
	private readonly concentrations: number[] = [];

	add(keywordId: string, concentration: number): void {
		this.ids.push(keywordId);
		this.concentrations.push(concentration);
	}

	/** Adds one persisted `keyword\0id` key; false when the key is not a keyword key. */
	addKeyed(key: string, concentration: number): boolean {
		if (!key.startsWith(KEYWORD_KEY_PREFIX)) return false;

		// A sliced id keeps its whole prefixed key string alive for the life
		// of the census; structuredClone materializes a string holding only
		// the id, with every code unit preserved.
		this.add(structuredClone(key.slice(KEYWORD_KEY_PREFIX.length)), concentration);

		return true;
	}

	build(): RecommendationKeywordConcentration {
		const addedIds = this.ids;
		const addedConcentrations = this.concentrations;

		// Order adds by (id, add position): duplicates land adjacent in add
		// order, so each group keeps its first position and its last value.
		const byId = Array.from({ length: addedIds.length }, (_, index) => index);
		byId.sort((left, right) => {
			const leftId = addedIds[left] ?? "";
			const rightId = addedIds[right] ?? "";
			if (leftId < rightId) return -1;
			if (leftId > rightId) return 1;

			return left - right;
		});

		const dedupedIds: string[] = [];
		const dedupedConcentrations: number[] = [];
		const firstPositions: number[] = [];
		let lastDedupedIndex = -1;
		for (const index of byId) {
			const id = addedIds[index] ?? "";
			if (lastDedupedIndex >= 0 && dedupedIds[lastDedupedIndex] === id) {
				dedupedConcentrations[lastDedupedIndex] = addedConcentrations[index] ?? 0;
				continue;
			}
			dedupedIds.push(id);
			dedupedConcentrations.push(addedConcentrations[index] ?? 0);
			firstPositions.push(index);
			lastDedupedIndex = dedupedIds.length - 1;
		}

		// Final arrays follow first-add order; the sorted index maps each
		// id-ordered entry to its position there. First positions are
		// distinct add indices in [0, addedIds.length), so scattering them
		// into an Int32Array orders entries linearly; add positions consumed
		// by duplicate adds stay -1 and are skipped while compacting.
		const byFirstPosition = new Int32Array(addedIds.length).fill(-1);
		for (let dedupedIndex = 0; dedupedIndex < dedupedIds.length; dedupedIndex += 1) {
			byFirstPosition[firstPositions[dedupedIndex] ?? 0] = dedupedIndex;
		}

		const ids: string[] = [];
		const concentrations = new Float64Array(dedupedIds.length);
		const sortedIndex = new Uint32Array(dedupedIds.length);
		let position = 0;
		for (const dedupedIndex of byFirstPosition) {
			if (dedupedIndex < 0) continue;

			ids[position] = dedupedIds[dedupedIndex] ?? "";
			concentrations[position] = dedupedConcentrations[dedupedIndex] ?? 0;
			sortedIndex[dedupedIndex] = position;
			position += 1;
		}

		return new RecommendationKeywordConcentration(ids, concentrations, sortedIndex);
	}
}
