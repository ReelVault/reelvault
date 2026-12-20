import { type SystemResourcesService, systemResourcesService } from "@/config/system-resources.service";
import { MIB } from "@/utils/bytes/bytes.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { isNotNullish, isRecord } from "@/utils/types/type.utils";

// Paginated lists re-run the same COUNT every page. The count scan (often with
// a correlated EXISTS per row) is serialized onto the same connection as the
// page query, so it lands directly in page latency. A short TTL keeps totals
// accurate enough for pagination UIs while removing the scan from pages 2+.
// Approved contract change (2026-09): totals may be up to 10 s stale.
const COUNT_CACHE_TTL_MS = 10_000;
/** A cached number plus one map slot, its key string and the promise wrapper. */
const COUNT_ENTRY_OVERHEAD_BYTES = 64;

export interface CachedCount {
	readonly total: number;
	readonly bytes: number;
}

export function countCacheBudgets(resources: Pick<SystemResourcesService, "getRamScaled">): { maxWeight: number; maxSize: number } {
	return {
		// 1 MiB per GiB: 2 MiB at 2 GiB, 8 MiB at 8 GiB, 16 MiB at 32 GiB.
		maxWeight: resources.getRamScaled(MIB, 2 * MIB, 16 * MIB),
		maxSize: resources.getRamScaled(64, 250, 2_000),
	};
}

export interface CountCacheOptions {
	readonly resources?: Pick<SystemResourcesService, "getRamScaled">;
	readonly maxWeight?: number;
	readonly maxSize?: number;
}

/** Injectable so a test can bound the cache without touching host RAM. */
export function createCountCache(options: CountCacheOptions = {}): MemoryCache<CachedCount> {
	const budgets = countCacheBudgets(options.resources ?? systemResourcesService);

	return new MemoryCache<CachedCount>({
		ttlMs: COUNT_CACHE_TTL_MS,
		maxSize: options.maxSize ?? budgets.maxSize,
		maxWeight: options.maxWeight ?? budgets.maxWeight,
		weigh: (entry) => entry.bytes,
		name: "db.count",
	});
}

const countCache = createCountCache();

function countCacheKey(tableName: string, filters: unknown): string {
	// Raw string key — micro-benchmarked ~7x faster than bunHash->hex on this
	// hot path (scripts/benchmarks/micro.ts); Map keys need no normalization.
	return `${tableName}:${JSON.stringify(filters ?? null)}`;
}

/**
 * Extracts only the filter values declared in the query map. The parsed
 * `filters` value is the raw request query, so hashing it directly folded
 * `page`/`limit`/`sortBy`/`fields` into the COUNT cache key and made every page
 * a cache miss.
 */
export function filterSignature(filters: unknown, filterMap: Record<string, unknown>): Array<[string, unknown]> {
	if (!isRecord(filters)) return [];

	// One pass: a map+filter pair built two throwaway arrays per COUNT key.
	const signature: Array<[string, unknown]> = [];
	for (const key of Object.keys(filterMap)) {
		const value = filters[key];
		if (isNotNullish(value)) signature.push([key, value]);
	}

	return signature;
}

/**
 * COUNT for paginated lists with a 10 s per-filter cache (see countCache).
 * Uses getOrSet to deduplicate concurrent identical count queries.
 */
export async function cachedCount(
	tableName: string,
	filters: unknown,
	runCount: () => Promise<number>,
	cache: MemoryCache<CachedCount> = countCache,
): Promise<number> {
	const key = countCacheKey(tableName, filters);
	const entry = await cache.getOrSet(key, async () => ({
		total: await runCount(),
		bytes: Buffer.byteLength(key, "utf8") + COUNT_ENTRY_OVERHEAD_BYTES,
	}));

	return entry.total;
}

/** Drops every cached COUNT. Tests call it between cases so one case's totals never answer for the next. */
export function clearCountCache(): void {
	countCache.clear();
}
