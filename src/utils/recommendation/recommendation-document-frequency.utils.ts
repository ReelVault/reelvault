import type { RecommendationDocumentFrequencyView, RecommendationFeatureKind } from "./recommendation-feature.utils";

/**
 * Branch order of the census, so entries built branch by branch arrive sorted
 * by (kind, id) and the builder only sorts when a branch breaks that order.
 */
const FEATURE_KINDS: readonly RecommendationFeatureKind[] = ["genre", "keyword", "cast", "credit", "collection"];

/** Kind code of a known prefix (the part of a feature key before the separator), or -1 when the prefix is not a kind. */
function kindCodeOfPrefix(prefix: string): 0 | 1 | 2 | 3 | 4 | -1 {
	switch (prefix) {
		case "genre":
			return 0;
		case "keyword":
			return 1;
		case "cast":
			return 2;
		case "credit":
			return 3;
		case "collection":
			return 4;
		default:
			return -1;
	}
}

/** Kind code of a typed feature kind. */
function kindCodeOfKind(kind: RecommendationFeatureKind): number {
	return FEATURE_KINDS.indexOf(kind);
}

/** Kind name for a stored code; codes only ever come from `kindCodeOfKind`, so the fallback is unreachable. */
function kindOfCode(code: number): RecommendationFeatureKind {
	return FEATURE_KINDS[code] ?? "genre";
}

/** True when (kindCode, id) sorts at or before the other pair. */
function pairAtOrBefore(kindCode: number, id: string, otherKindCode: number, otherId: string): boolean {
	if (kindCode !== otherKindCode) return kindCode < otherKindCode;

	return id <= otherId;
}

/** The interned parallel arrays behind a document-frequency value; the constructor's inverse. */
export interface RecommendationDocumentFrequencyParts {
	ids: readonly string[];
	kindCodes: Uint8Array;
	counts: Uint32Array;
}

/**
 * Document frequencies interned as parallel arrays sorted by (kind, id): one
 * retained bare id string per feature, a kind code per entry and the count in
 * a `Uint32Array`, instead of a `Map` keyed by a freshly allocated
 * `kind\0id` string per feature. Lookups binary-search the arrays; iteration
 * rebuilds the prefixed keys, so callers keep seeing a read-only string map.
 */
export class RecommendationDocumentFrequency implements RecommendationDocumentFrequencyView {
	readonly size: number;
	readonly [Symbol.toStringTag] = "RecommendationDocumentFrequency";
	private readonly ids: readonly string[];
	private readonly kindCodes: Uint8Array;
	private readonly counts: Uint32Array;

	constructor(ids: readonly string[], kindCodes: Uint8Array, counts: Uint32Array) {
		this.ids = ids;
		this.kindCodes = kindCodes;
		this.counts = counts;
		this.size = ids.length;
	}

	get(key: string): number | undefined {
		const separatorIndex = key.indexOf("\u0000");
		if (separatorIndex === -1) return undefined;

		const kindCode = kindCodeOfPrefix(key.slice(0, separatorIndex));
		if (kindCode === -1) return undefined;

		const id = key.slice(separatorIndex + 1);
		let low = 0;
		let high = this.size - 1;
		while (low <= high) {
			const middle = (low + high) >> 1;
			const middleKindCode = this.kindCodes[middle] ?? -1;
			if (middleKindCode < kindCode) {
				low = middle + 1;
				continue;
			}
			if (middleKindCode > kindCode) {
				high = middle - 1;
				continue;
			}
			const middleId = this.ids[middle] ?? "";
			if (middleId < id) {
				low = middle + 1;
				continue;
			}
			if (middleId > id) {
				high = middle - 1;
				continue;
			}

			return this.counts[middle];
		}

		return undefined;
	}

	has(key: string): boolean {
		return this.get(key) !== undefined;
	}

	*entries(): IterableIterator<[string, number]> {
		for (let index = 0; index < this.size; index += 1) {
			yield [`${kindOfCode(this.kindCodes[index] ?? 0)}\u0000${this.ids[index] ?? ""}`, this.counts[index] ?? 0];
		}
	}

	*keys(): IterableIterator<string> {
		for (const [key] of this.entries()) yield key;
	}

	*values(): IterableIterator<number> {
		for (const [, value] of this.entries()) yield value;
	}

	forEach(callbackfn: (value: number, key: string, map: RecommendationDocumentFrequencyView) => void, thisArg?: unknown): void {
		const callback = thisArg === undefined ? callbackfn : callbackfn.bind(thisArg);
		for (const [key, value] of this.entries()) callback(value, key, this);
	}

	[Symbol.iterator](): IterableIterator<[string, number]> {
		return this.entries();
	}

	/** The interned arrays, for a consumer that rebuilds the value elsewhere (a worker reply). */
	toParts(): RecommendationDocumentFrequencyParts {
		return { ids: this.ids, kindCodes: this.kindCodes, counts: this.counts };
	}
}

/**
 * Accumulates document frequencies branch by branch. Adjacent duplicates keep
 * the last count, matching the `Map.set` the census folded rows into before;
 * `build` sorts the entries when a branch arrives out of (kind, id) order.
 */
export class RecommendationDocumentFrequencyBuilder {
	private ids: string[] = [];
	private kindCodes = new Uint8Array(256);
	private counts = new Uint32Array(256);
	private length = 0;
	private sorted = true;
	private lastKindCode = -1;
	private lastId = "";

	add(kind: RecommendationFeatureKind, id: string, df: number): void {
		this.addByCode(kindCodeOfKind(kind), id, df);
	}

	/** Adds one persisted `kind\0id` key; false when the key carries no known kind. */
	addKeyed(key: string, df: number): boolean {
		const separatorIndex = key.indexOf("\u0000");
		if (separatorIndex === -1) return false;

		const kindCode = kindCodeOfPrefix(key.slice(0, separatorIndex));
		if (kindCode === -1) return false;

		// A sliced id keeps its whole prefixed key string alive for the life
		// of the census; structuredClone materializes a string holding only
		// the id, with every code unit preserved.
		this.addByCode(kindCode, structuredClone(key.slice(separatorIndex + 1)), df);

		return true;
	}

	build(): RecommendationDocumentFrequency {
		if (!this.sorted) return this.buildSorted();

		return new RecommendationDocumentFrequency(
			this.ids.slice(0, this.length),
			this.kindCodes.slice(0, this.length),
			this.counts.slice(0, this.length),
		);
	}

	private addByCode(kindCode: number, id: string, df: number): void {
		if (df <= 0) return;

		if (this.length > 0 && kindCode === this.lastKindCode && id === this.lastId) {
			this.counts[this.length - 1] = df;
			return;
		}

		if (!pairAtOrBefore(this.lastKindCode, this.lastId, kindCode, id)) this.sorted = false;

		this.ensureCapacity();
		this.ids[this.length] = id;
		this.kindCodes[this.length] = kindCode;
		this.counts[this.length] = df;
		this.length += 1;
		this.lastKindCode = kindCode;
		this.lastId = id;
	}

	private ensureCapacity(): void {
		if (this.length < this.kindCodes.length) return;

		const kindCodes = new Uint8Array(this.kindCodes.length * 2);
		kindCodes.set(this.kindCodes);
		this.kindCodes = kindCodes;
		const counts = new Uint32Array(this.counts.length * 2);
		counts.set(this.counts);
		this.counts = counts;
	}

	private buildSorted(): RecommendationDocumentFrequency {
		const order = Array.from({ length: this.length }, (_, index) => index);
		order.sort((left, right) => {
			const leftKind = this.kindCodes[left] ?? 0;
			const rightKind = this.kindCodes[right] ?? 0;
			if (leftKind !== rightKind) return leftKind - rightKind;

			const leftId = this.ids[left] ?? "";
			const rightId = this.ids[right] ?? "";
			if (leftId < rightId) return -1;
			if (leftId > rightId) return 1;

			return 0;
		});

		const ids: string[] = [];
		const kindCodes = new Uint8Array(this.length);
		const counts = new Uint32Array(this.length);
		let length = 0;
		for (const index of order) {
			const kindCode = this.kindCodes[index] ?? 0;
			const id = this.ids[index] ?? "";
			// Duplicates are adjacent after the sort and stable, so keeping the
			// last occurrence written matches the old map's last-wins folds.
			if (length > 0 && kindCodes[length - 1] === kindCode && ids[length - 1] === id) {
				counts[length - 1] = this.counts[index] ?? 0;
				continue;
			}
			ids[length] = id;
			kindCodes[length] = kindCode;
			counts[length] = this.counts[index] ?? 0;
			length += 1;
		}

		return new RecommendationDocumentFrequency(ids, kindCodes.subarray(0, length), counts.subarray(0, length));
	}
}
