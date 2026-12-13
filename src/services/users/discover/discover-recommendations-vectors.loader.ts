import { HOUR } from "@/config/server/server.constants";
import { type SystemResourcesService, systemResourcesService } from "@/config/system-resources.service";
import {
	buildRecommendationItemVector,
	type RecommendationItemVector,
} from "@/services/users/recommendations/recommendation-vector.builder";
import { groupBy } from "@/utils/array/array.utils";
import { throwIfAborted } from "@/utils/async/cancellation.utils";
import { MIB } from "@/utils/bytes/bytes.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";
import {
	RecommendationFeatureInterner,
	type RecommendationFeatureRow,
	type RecommendationFeatureStats,
} from "@/utils/recommendation/recommendation-feature.utils";

interface CachedItemVector {
	vector: RecommendationItemVector;
	generation: number;
}

/**
 * Measured 2026-12-13 (Bun.gc heap delta, real builder + shared interner, scored
 * mirror populated): 14.4 KiB/vector at 39 features, 4.4 KiB at 10, against
 * 7.4 KiB weighed at 96 B/slot. 192 B/slot keeps weighed within ~9% of real.
 */
const VECTOR_SLOT_BYTES = 192;
const VECTOR_ENTRY_OVERHEAD_BYTES = 256;

export function weighRecommendationItemVector(cached: CachedItemVector): number {
	return VECTOR_ENTRY_OVERHEAD_BYTES + (cached.vector.features.size + cached.vector.weights.size) * VECTOR_SLOT_BYTES;
}

export function itemVectorCacheBudgets(resources: Pick<SystemResourcesService, "getRamScaled">) {
	return { maxWeight: resources.getRamScaled(8 * MIB, 16 * MIB, 128 * MIB), maxSize: 5000 };
}

export interface ItemVectorCacheOptions {
	readonly resources?: Pick<SystemResourcesService, "getRamScaled">;
	readonly maxWeight?: number;
	readonly maxSize?: number;
}

export function createRecommendationItemVectorCache(options: ItemVectorCacheOptions = {}): MemoryCache<CachedItemVector> {
	const budgets = itemVectorCacheBudgets(options.resources ?? systemResourcesService);

	return new MemoryCache<CachedItemVector>({
		ttlMs: HOUR,
		maxSize: options.maxSize ?? budgets.maxSize,
		maxWeight: options.maxWeight ?? budgets.maxWeight,
		weigh: weighRecommendationItemVector,
		name: "recommendation.item-vectors",
	});
}

export const recommendationItemVectorCache = createRecommendationItemVectorCache();

export function creditRolesOf(stats: RecommendationFeatureStats): string[] {
	return [...(stats.roleWeights?.keys() ?? [])];
}

export interface VectorLoaderDependencies {
	readonly cache: MemoryCache<CachedItemVector>;
	readonly findRows: (ids: readonly string[], creditRoles: readonly string[]) => RecommendationFeatureRow[];
}

/** A mostly-stale cache is cheaper to rebuild than to reconcile id by id. */
function retireStaleVectors(cache: MemoryCache<CachedItemVector>, generation: number): void {
	const all = cache.values();
	if (all.filter((entry) => entry.generation !== generation).length * 4 > all.length) cache.clear();
}

/** One lookup per id; a stale entry found on the way is dropped. */
function readVectorCache(cache: MemoryCache<CachedItemVector>, ids: readonly string[], generation: number) {
	const cachedById = new Map<string, CachedItemVector>();
	const missing: string[] = [];
	for (const id of ids) {
		const cached = cache.get(id);
		if (cached?.generation === generation) {
			cachedById.set(id, cached);
			continue;
		}
		if (cached) cache.delete(id);
		missing.push(id);
	}

	return { cachedById, missing };
}

export interface VectorLoadYieldOptions {
	readonly signal?: AbortSignal | undefined;
	readonly yieldLoop?: (() => Promise<void> | undefined) | undefined;
}

/** Synchronous vector load, plus a yielding variant that builds the same vectors in the same order. */
export interface VectorLoader {
	(ids: readonly string[], stats: RecommendationFeatureStats, generation: number): Map<string, RecommendationItemVector>;
	loadAsync: (
		ids: readonly string[],
		stats: RecommendationFeatureStats,
		generation: number,
		options?: VectorLoadYieldOptions,
	) => Promise<Map<string, RecommendationItemVector>>;
}

/** Loads vectors for `ids` under one census generation, clearing a mostly-stale cache. */
export function createVectorLoader(dependencies: VectorLoaderDependencies): VectorLoader {
	let seenGeneration = -1;
	// One interner per census generation: every vector compared during a build
	// was loaded under it, and cached vectors retire with their generation.
	let interner = new RecommendationFeatureInterner();

	function prepareLoad(ids: readonly string[], stats: RecommendationFeatureStats, generation: number) {
		if (seenGeneration !== generation) {
			seenGeneration = generation;
			interner = new RecommendationFeatureInterner();
			retireStaleVectors(dependencies.cache, generation);
		}

		const uniqueIds = [...new Set(ids)];
		const { cachedById, missing } = readVectorCache(dependencies.cache, uniqueIds, generation);
		const rowsByMetadata = groupBy(dependencies.findRows(missing, creditRolesOf(stats)), (row) => row.metadataId);

		return { uniqueIds, cachedById, rowsByMetadata, stats, generation };
	}

	function buildVector(id: string, prepared: ReturnType<typeof prepareLoad>, vectors: Map<string, RecommendationItemVector>): void {
		const cached = prepared.cachedById.get(id);
		if (cached) {
			vectors.set(id, cached.vector);
			return;
		}

		const rows = prepared.rowsByMetadata.get(id) ?? [];
		if (rows.length === 0) return;

		const vector = buildRecommendationItemVector(id, rows, prepared.stats, interner);
		dependencies.cache.set(id, { vector, generation: prepared.generation });
		vectors.set(id, vector);
	}

	function loadVectors(
		ids: readonly string[],
		stats: RecommendationFeatureStats,
		generation: number,
	): Map<string, RecommendationItemVector> {
		const prepared = prepareLoad(ids, stats, generation);
		const vectors = new Map<string, RecommendationItemVector>();

		for (const id of prepared.uniqueIds) buildVector(id, prepared, vectors);

		return vectors;
	}

	// Same prepare (one row fetch, same rows in the same order) and the same sequential
	// build loop as the synchronous load; only the hand-backs between ids are added, so
	// interner assignments and map order are identical.
	async function loadAsync(
		ids: readonly string[],
		stats: RecommendationFeatureStats,
		generation: number,
		options: VectorLoadYieldOptions = {},
	): Promise<Map<string, RecommendationItemVector>> {
		const prepared = prepareLoad(ids, stats, generation);
		const vectors = new Map<string, RecommendationItemVector>();

		for (const id of prepared.uniqueIds) {
			throwIfAborted(options.signal);
			buildVector(id, prepared, vectors);
			const pending = options.yieldLoop?.();
			if (pending) await pending;
		}

		return vectors;
	}

	return Object.assign(loadVectors, { loadAsync });
}
