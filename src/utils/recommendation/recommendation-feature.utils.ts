/**
 * Pure math shared by the recommendation readers and services. Lives in `utils/`
 * because repositories (the leaf layer) and services both build feature keys.
 */
/**
 * `credit` is any crew credit. Providers name jobs freely (TMDB "Director", a
 * MAL role, a sidecar `<role>`, any language), so no job name is assumed: the
 * census measures how much each job says about a title (`roleWeights`).
 */
export type RecommendationFeatureKind = "genre" | "keyword" | "cast" | "credit" | "collection";

export interface RecommendationFeatureRef {
	kind: RecommendationFeatureKind;
	id: string;
}

/** One feature row as read from the catalog, before IDF weighting. */
export interface RecommendationFeatureRow extends RecommendationFeatureRef {
	metadataId: string;
	label: string | null;
	/** The provider's job name for a `credit`; null for every other kind. */
	role?: string | null | undefined;
}

/**
 * Read-only string-to-count map as the census exposes it. The retained
 * census value is the interned-array `RecommendationDocumentFrequency`;
 * structurally it is the part of `ReadonlyMap` the consumers use, and a
 * plain `Map` still satisfies it (tests build fixture stats with one).
 */
export interface RecommendationDocumentFrequencyView extends Iterable<[string, number]> {
	readonly size: number;
	get(key: string): number | undefined;
	has(key: string): boolean;
	keys(): IterableIterator<string>;
	values(): IterableIterator<number>;
	entries(): IterableIterator<[string, number]>;
	forEach(callbackfn: (value: number, key: string, map: RecommendationDocumentFrequencyView) => void, thisArg?: unknown): void;
}

/**
 * Read-only keyword-to-concentration map as the census exposes it. The
 * retained census value is the interned-array `RecommendationKeywordConcentration`;
 * a plain `Map` still satisfies it (tests build fixture stats with one).
 */
export interface RecommendationKeywordConcentrationView extends Iterable<[string, number]> {
	readonly size: number;
	get(key: string): number | undefined;
	has(key: string): boolean;
	keys(): IterableIterator<string>;
	values(): IterableIterator<number>;
	entries(): IterableIterator<[string, number]>;
	forEach(callbackfn: (value: number, key: string, map: RecommendationKeywordConcentrationView) => void, thisArg?: unknown): void;
}

export interface RecommendationFeatureStats {
	totalTitles: number;
	documentFrequency: RecommendationDocumentFrequencyView;
	globalMeanRating: number;
	/** Keyword -> 0..1 genre concentration, keyed by `recommendationFeatureKey("keyword", id)`. */
	keywordConcentration?: RecommendationKeywordConcentrationView;
	/** Crew job -> 0..1 weight, for the jobs at or above `RECOMMENDATION_CREDIT_MIN_ROLE_WEIGHT`. */
	roleWeights?: ReadonlyMap<string, number>;
}

export interface RecommendationVector {
	weights: Map<string, number>;
	norm: number;
	/**
	 * Dense int ids parallel to `weights` iteration order, interned by
	 * `interner`. Present only on vectors built under that interner; absent
	 * vectors fall back to the string-keyed paths, which are identical.
	 */
	featureIds?: Int32Array | undefined;
	interner?: RecommendationFeatureInterner | undefined;
}

/**
 * Interns feature keys to dense int32 ids so scoring can probe by index
 * instead of hashing a string key per pair. One interner serves every vector
 * of one census generation (the vector loader owns it and vectors are only
 * ever compared within that generation); it only grows, and ids are stable
 * for its lifetime. Probing reuses stamped scratch arrays owned here: a
 * `stamp` followed by `probe`s is one synchronous unit with no interleaving.
 * It also retains the canonical key string of each distinct key, so vectors
 * built under it share that string instead of one copy per title.
 */
export class RecommendationFeatureInterner {
	private readonly idsByKey = new Map<string, number>();
	private readonly keysById: string[] = [];
	private stampedValues = new Float64Array(0);
	private stampEpochs = new Int32Array(0);
	private epoch = 0;

	intern(key: string): number {
		const existing = this.idsByKey.get(key);
		if (existing !== undefined) return existing;

		const id = this.idsByKey.size;
		this.idsByKey.set(key, id);
		this.keysById[id] = key;
		return id;
	}

	/** The stored key string for `key`, interning it first: one string object per distinct key. */
	canonicalKey(key: string): string {
		const id = this.intern(key);

		return this.keysById[id] ?? key;
	}

	/** Stamps `values` by `ids` for immediate probing; the next stamp overwrites them. */
	stamp(ids: Int32Array, values: readonly number[]): void {
		this.ensureCapacity();
		this.epoch += 1;
		if (this.epoch >= 2_147_483_647) {
			this.stampEpochs.fill(0);
			this.epoch = 1;
		}

		for (let index = 0; index < ids.length; index += 1) {
			const id = ids[index] ?? 0;
			this.stampEpochs[id] = this.epoch;
			this.stampedValues[id] = values[index] ?? 0;
		}
	}

	probe(id: number): number | undefined {
		return this.stampEpochs[id] === this.epoch ? this.stampedValues[id] : undefined;
	}

	private ensureCapacity(): void {
		if (this.stampedValues.length >= this.idsByKey.size) return;

		let capacity = Math.max(256, this.stampedValues.length * 2);
		while (capacity < this.idsByKey.size) capacity *= 2;

		const stampedValues = new Float64Array(capacity);
		stampedValues.set(this.stampedValues);
		this.stampedValues = stampedValues;
		const stampEpochs = new Int32Array(capacity);
		// Stamps never outlive one synchronous scoring step, so the old epochs
		// need not survive a grow; the next stamp rewrites every probed id.
		this.stampEpochs = stampEpochs;
	}
}

/** Upper bound on IDF: an obscure one-off feature must not erase every other signal. */
export const MAX_RECOMMENDATION_IDF = 8;

/**
 * Jobs below this weight are left out. In a TMDB catalog this keeps one-per-title
 * heads of department (director 0.92, cinematographer 0.87, composer 0.77,
 * screenplay 0.32) and drops crowded or rare jobs (executive producer 0.2,
 * stunts 0.04, a unit publicist on a sixth of the titles).
 */
export const RECOMMENDATION_CREDIT_MIN_ROLE_WEIGHT = 0.25;

/**
 * How much one crew job says about a title, from the catalog alone: the share
 * of titles of a type that credit the job, divided by how many people a title
 * credits in it. A job every title has once scores near 1; a job only some
 * titles have, or one shared by a crowd, scores near 0. Works for any provider
 * and any language because the job name is never read.
 */
export function crewRoleWeight(titlesWithJob: number, typeTitles: number, credits: number): number {
	if (titlesWithJob <= 0 || typeTitles <= 0 || credits <= 0) return 0;

	const coverage = titlesWithJob / typeTitles;
	const creditsPerTitle = credits / titlesWithJob;

	return Math.min(1, coverage / creditsPerTitle);
}

export function recommendationFeatureKey(kind: RecommendationFeatureKind, id: string): string {
	return `${kind}\u0000${id}`;
}

/**
 * Scale-free specificity: how much of the catalog a feature fails to cover.
 * `idf / ln(1 + N)` is 1 for a unique feature and near 0 for one present
 * everywhere, so the same threshold works for a 50-title anime library and a
 * 50,000-title movie library. No provider or language assumptions.
 */
export function recommendationFeatureSpecificity(idf: number, totalTitles: number): number {
	if (totalTitles <= 0) return 0;

	return idf / Math.log(1 + totalTitles);
}

/**
 * Smoothed inverse document frequency. Always positive, so a feature never
 * becomes a negative signal just because it appears in most of the catalog.
 */
export function inverseDocumentFrequency(totalTitles: number, documentFrequency: number): number {
	if (totalTitles <= 0) return 0;

	const safeFrequency = Math.max(0, documentFrequency);

	return Math.min(MAX_RECOMMENDATION_IDF, Math.log(1 + totalTitles / (1 + safeFrequency)));
}

/** L2-normalizes a sparse weight map so a title with many features cannot outscore a focused one. */
export function normalizeRecommendationVector(
	weights: ReadonlyMap<string, number>,
	interner?: RecommendationFeatureInterner,
): RecommendationVector {
	let sumSquares = 0;
	for (const weight of weights.values()) sumSquares += weight * weight;

	const norm = Math.sqrt(sumSquares);
	if (norm === 0) {
		if (interner) return { weights: new Map(), norm: 0, featureIds: new Int32Array(0), interner };

		return { weights: new Map(), norm: 0 };
	}

	const normalized = new Map<string, number>();
	const featureIds = interner ? new Int32Array(weights.size) : undefined;
	let index = 0;
	for (const [key, weight] of weights) {
		normalized.set(key, weight / norm);
		if (featureIds && interner) {
			featureIds[index] = interner.intern(key);
			index += 1;
		}
	}

	if (featureIds && interner) return { weights: normalized, norm: 1, featureIds, interner };

	return { weights: normalized, norm: 1 };
}

/**
 * Parallel key/value arrays of a weights map, cached by the map itself. Vectors
 * are immutable once built, and the map key is weak so retired vectors are
 * collected with their cache entry. Summation stays in map insertion order.
 */
const indexedWeightsCache = new WeakMap<ReadonlyMap<string, number>, { keys: string[]; values: number[] }>();

function indexedWeightsOf(weights: ReadonlyMap<string, number>): { keys: string[]; values: number[] } {
	let indexed = indexedWeightsCache.get(weights);
	if (!indexed) {
		const keys: string[] = [];
		const values: number[] = [];
		for (const [key, weight] of weights) {
			keys.push(key);
			values.push(weight);
		}

		indexed = { keys, values };
		indexedWeightsCache.set(weights, indexed);
	}

	return indexed;
}

/** Cosine similarity of two L2-normalized sparse vectors. */
export function cosineSimilarity(left: RecommendationVector, right: RecommendationVector): number {
	if (left.norm === 0 || right.norm === 0) return 0;

	const interner = left.interner;
	const leftIds = left.featureIds;
	const rightIds = right.featureIds;
	if (
		interner !== undefined &&
		interner === right.interner &&
		leftIds !== undefined &&
		rightIds !== undefined &&
		leftIds.length === left.weights.size &&
		rightIds.length === right.weights.size
	) {
		const [small, smallIds, large, largeIds] =
			leftIds.length <= rightIds.length ? [left, leftIds, right, rightIds] : [right, rightIds, left, leftIds];
		const smallValues = indexedWeightsOf(small.weights).values;
		// Stamp the large side by int id, then sum in the small side's insertion
		// order exactly like the string path: same products, same order, bit-identical.
		interner.stamp(largeIds, indexedWeightsOf(large.weights).values);

		let dot = 0;
		for (let index = 0; index < smallIds.length; index += 1) {
			const other = interner.probe(smallIds[index] ?? 0);
			if (other !== undefined) dot += (smallValues[index] ?? 0) * other;
		}

		return dot / (left.norm * right.norm);
	}

	const [small, large] = left.weights.size <= right.weights.size ? [left, right] : [right, left];
	const { keys, values } = indexedWeightsOf(small.weights);

	let dot = 0;
	for (let index = 0; index < keys.length; index++) {
		const other = large.weights.get(keys[index] ?? "");
		if (other !== undefined) dot += (values[index] ?? 0) * other;
	}

	return dot / (left.norm * right.norm);
}

/**
 * How narrowly a keyword is confined to genres, on 0..1. A keyword spread
 * evenly over many genres scores 0; one used in a single genre scores 1.
 * Both the entropy and its maximum use the observed genre count, so no genre
 * name, provider taxonomy or language is assumed.
 */
export function keywordGenreConcentration(genreCounts: ReadonlyMap<string, number>): number {
	let total = 0;
	for (const count of genreCounts.values()) total += count;
	if (genreCounts.size <= 1 || total <= 0) return 1;

	let entropy = 0;
	for (const count of genreCounts.values()) {
		const share = count / total;
		if (share > 0) entropy -= share * Math.log(share);
	}

	const maxEntropy = Math.log(genreCounts.size);
	return Math.max(0, Math.min(1, 1 - entropy / maxEntropy));
}
