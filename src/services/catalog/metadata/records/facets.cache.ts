import type { FacetResults } from "@reelvault/sdk/common";

import { type SystemResourcesService, systemResourcesService } from "@/config/system-resources.service";
import type { MetadataRepositoryFilters } from "@/repositories/catalog/metadata-filters.utils";
import type { MetadataFacetName } from "@/repositories/catalog/metadata/facets.reader";
import { MIB } from "@/utils/bytes/bytes.utils";
import { estimateJsonHeapBytes } from "@/utils/cache/memory-cache/heap-weight.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { isRecord } from "@/utils/types/type.utils";

/**
 * Every requested facet set is cached, not just the default six (the export names keep their original
 * `default` spelling). The key space grows with profile × filters × facet set, but `maxSize` caps the
 * live entries at 256 with LRU eviction, and the byte budget caps the retained heap however large one
 * entry is: a keyword facet over 10k buckets weighs ~1.5 MiB, so the count cap alone would retain
 * ~300 MiB of those. The budget still holds 256 default facet sets (~52 KiB weighed each, measured),
 * so weight eviction only bounds the keyword-heavy worst case.
 */
const FACETS_CACHE_TTL_MS = 45_000;
const FACETS_CACHE_MAX_SIZE = 256;

/**
 * Total weighed bytes the facet cache may retain: 16 MiB per GiB of RAM — 16 MiB at 1 GiB,
 * 32 MiB at 2 GiB, capped at 64 MiB from 4 GiB (unknown RAM takes the 16 MiB floor). The floor
 * holds all 256 count-capped default entries and only ~10 of the 10k-bucket keyword entries.
 */
export function facetCacheByteBudget(resources: Pick<SystemResourcesService, "getRamScaled">): number {
	return resources.getRamScaled(16 * MIB, 16 * MIB, 64 * MIB);
}

/** Builds the facet cache wired with the RAM-scaled byte budget; the singleton below is the production instance. */
export function createDefaultFacetCache(
	resources: Pick<SystemResourcesService, "getRamScaled"> = systemResourcesService,
): MemoryCache<FacetResults> {
	return new MemoryCache<FacetResults>({
		ttlMs: FACETS_CACHE_TTL_MS,
		maxSize: FACETS_CACHE_MAX_SIZE,
		maxWeight: facetCacheByteBudget(resources),
		weigh: estimateJsonHeapBytes,
		name: "catalog.default-facets",
	});
}

export const defaultFacetCache = createDefaultFacetCache();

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
