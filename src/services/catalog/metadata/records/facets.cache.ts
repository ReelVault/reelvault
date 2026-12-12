import type { FacetResults } from "@reelvault/sdk/common";
import type { MetadataFacetName } from "@/repositories/catalog/metadata/facets.reader";
import type { MetadataRepositoryFilters } from "@/repositories/catalog/metadata-filters.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { isRecord } from "@/utils/types/type.utils";

/**
 * Every requested facet set is cached, not just the default six (the export names keep their original
 * `default` spelling). The key space grows with profile × filters × facet set, but `maxSize` caps the
 * live entries at 256 with LRU eviction, so memory stays bounded however many distinct keys are asked for.
 */
const FACETS_CACHE_TTL_MS = 45_000;
const FACETS_CACHE_MAX_SIZE = 256;

export const defaultFacetCache = new MemoryCache<FacetResults>({
	ttlMs: FACETS_CACHE_TTL_MS,
	maxSize: FACETS_CACHE_MAX_SIZE,
	name: "catalog.default-facets",
});

/** Order-independent serialization, so two query strings with the same filters share one entry. */
function stableJson(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map((entry) => stableJson(entry)).join(",")}]`;
	if (isRecord(value)) {
		return `{${Object.keys(value)
			.toSorted()
			.map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`)
			.join(",")}}`;
	}

	return JSON.stringify(value);
}

/**
 * One entry per (viewer profile, filter set, facet set); the profile prefix makes a profile write a
 * bounded key scan. Facet names stay in requested order so a cached result keeps the response's key order.
 */
export function defaultFacetCacheKey(
	filters: MetadataRepositoryFilters,
	viewerProfileId: string | undefined,
	facets: readonly MetadataFacetName[],
): string {
	return `${viewerProfileId ?? "anonymous"}:${stableJson(filters)}:${facets.join(",")}`;
}

export function clearDefaultFacetCache(): void {
	defaultFacetCache.clear();
}

export function clearDefaultFacetCacheForProfile(profileId: string): void {
	for (const key of defaultFacetCache.keys()) {
		if (key.startsWith(`${profileId}:`)) defaultFacetCache.delete(key);
	}
}
