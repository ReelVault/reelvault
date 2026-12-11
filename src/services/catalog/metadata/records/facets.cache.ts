import type { FacetResults } from "@reelvault/sdk/common";
import type { MetadataRepositoryFilters } from "@/repositories/catalog/metadata/metadata-filters.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { isRecord } from "@/utils/types/type.utils";

/** The default six facets are cheap to serve from memory; the other six stay computed on demand. */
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

/** One entry per (filter set, viewer profile); the profile prefix makes a profile write a bounded key scan. */
export function defaultFacetCacheKey(filters: MetadataRepositoryFilters, viewerProfileId: string | undefined): string {
	return `${viewerProfileId ?? "anonymous"}:${stableJson(filters)}`;
}

export function clearDefaultFacetCache(): void {
	defaultFacetCache.clear();
}

export function clearDefaultFacetCacheForProfile(profileId: string): void {
	for (const key of defaultFacetCache.keys()) {
		if (key.startsWith(`${profileId}:`)) defaultFacetCache.delete(key);
	}
}
