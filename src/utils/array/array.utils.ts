import { isNonEmptyString } from "@/utils/types/type.utils";

export function hasEntry(entries: object | Record<string, unknown> | undefined | null): boolean {
	if (entries === undefined || entries === null) return false;

	return Object.keys(entries).length > 0;
}

/**
 * Splits an array into chunks of a given size. The size must be a positive
 * integer: zero or a negative size would never advance the loop.
 */
export function chunk<T>(array: readonly T[], size: number): T[][] {
	if (!(Number.isInteger(size) && size > 0)) throw new RangeError(`Chunk size must be a positive integer, got ${size}`);

	const chunks: T[][] = [];
	for (let i = 0; i < array.length; i += size) {
		chunks.push(array.slice(i, i + size));
	}

	return chunks;
}

/** Item with the highest `scoreOf(item)`; ties keep the first seen. */
export function maxBy<T>(items: readonly T[], scoreOf: (item: T) => number): T | undefined {
	let best: T | undefined;
	let bestScore = Number.NEGATIVE_INFINITY;
	for (const item of items) {
		const score = scoreOf(item);
		if (!best || score > bestScore) {
			best = item;
			bestScore = score;
		}
	}

	return best;
}

/**
 * The `limit` highest-scoring items, highest first. Equal scores keep input
 * order, matching a stable descending sort truncated to `limit` — a tie at
 * the boundary keeps the earliest items. Scores must be finite.
 */
export function topBy<T>(items: Iterable<T>, limit: number, scoreOf: (item: T) => number): T[] {
	const cap = Math.trunc(limit);
	if (!(cap > 0)) return [];

	const best: T[] = [];
	const bestScores: number[] = [];
	for (const item of items) {
		const score = scoreOf(item);
		let insertAt = best.length;
		while (insertAt > 0) {
			const previousScore = bestScores[insertAt - 1];
			if (previousScore === undefined || previousScore >= score) break;

			insertAt--;
		}

		// A full list whose insertion point is the end holds only items scoring
		// at least this one (earlier input order wins any tie).
		if (insertAt === best.length && best.length >= cap) continue;

		best.splice(insertAt, 0, item);
		bestScores.splice(insertAt, 0, score);
		if (best.length > cap) {
			best.pop();
			bestScores.pop();
		}
	}

	return best;
}

/**
 * Deduplicates an array, optionally extracting a key first.
 * Replaces both `[...new Set(array)]` and `[...new Set(array.map(x => x.field))]`.
 */
export function unique<T>(items: readonly T[]): T[];

export function unique<T, K>(items: readonly T[], keySelector: (item: T) => K): K[];

export function unique<T, K>(items: readonly T[], keySelector?: (item: T) => K): Array<T | K> {
	if (keySelector) {
		const set = new Set<K>();
		for (const item of items) set.add(keySelector(item));

		return [...set];
	}

	// add() grows the set only on a first occurrence (SameValueZero), so the
	// output is pushed while filling instead of building the Set and spreading it.
	const set = new Set<T>();
	const result: T[] = [];
	let sawNegativeZero = false;
	for (const item of items) {
		const sizeBefore = set.size;
		set.add(item);
		if (set.size > sizeBefore) {
			result.push(item);
			if (Object.is(item, -0)) sawNegativeZero = true;
		}
	}

	// The set stores -0 as +0; fall back to its values for exact parity.
	return sawNegativeZero ? [...set] : result;
}

/**
 * Builds a Map from an array by key selector (and optional value selector).
 * Replaces the common `new Map(array.map(x => [x.id, x]))` pattern.
 */
export function toMap<T, K>(items: readonly T[], keySelector: (item: T) => K): Map<K, T>;

export function toMap<T, K, V>(items: readonly T[], keySelector: (item: T) => K, valueSelector: (item: T) => V): Map<K, V>;

export function toMap<T, K, V = T>(items: readonly T[], keySelector: (item: T) => K, valueSelector?: (item: T) => V): Map<K, V | T> {
	const map = new Map<K, V | T>();
	for (const item of items) map.set(keySelector(item), valueSelector ? valueSelector(item) : item);

	return map;
}

/**
 * Extracts defined (`string`) `id` fields from an array of objects.
 * Skips items where `id` is null, undefined, or empty after trimming.
 * Replaces the common `?.map(x => x.id).filter(id => Boolean(id)) || []` pattern.
 */
export function pluckValidIds(items: Array<{ id?: string | null | undefined }> | undefined): string[] {
	if (!items) return [];

	const result: string[] = [];
	for (const item of items) {
		const id = item.id;
		if (isNonEmptyString(id)) result.push(id);
	}

	return result;
}

/**
 * Trims whitespace from each string and filters out empty results.
 * Replaces the common `.map(x => x.trim()).filter(Boolean)` chain.
 */
export function trimAndFilter(items: readonly string[]): string[] {
	const result: string[] = [];
	for (const item of items) {
		const trimmed = item.trim();
		if (trimmed.length > 0) result.push(trimmed);
	}

	return result;
}

/**
 * Splits a comma-separated list into trimmed, non-empty entries.
 */
export function splitCommaList(value: string | undefined): string[] {
	if (!value) return [];

	return trimAndFilter(value.split(","));
}

/**
 * Groups items by a key derived from each item.
 * Items with null/undefined keys are omitted.
 */
export function groupBy<T, K extends string | number | symbol>(
	items: readonly T[],
	keySelector: (item: T) => K | null | undefined,
): Map<K, T[]>;

export function groupBy<T, K extends string | number | symbol, V>(
	items: readonly T[],
	keySelector: (item: T) => K | null | undefined,
	valueSelector: (item: T) => V,
): Map<K, V[]>;

export function groupBy<T, K extends string | number | symbol, V>(
	items: readonly T[],
	keySelector: (item: T) => K | null | undefined,
	valueSelector?: (item: T) => V,
): Map<K, Array<V | T>> {
	const map = new Map<K, Array<V | T>>();
	for (const item of items) {
		const key = keySelector(item);
		if (key === null || key === undefined) continue;

		const value = valueSelector ? valueSelector(item) : item;
		const existing = map.get(key);
		if (existing) {
			existing.push(value);
		} else {
			map.set(key, [value]);
		}
	}

	return map;
}
