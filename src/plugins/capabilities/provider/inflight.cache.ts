import type { ProviderDiscoveryResult, ProviderResultGenre } from "@reelvault/sdk/plugin";

import { serverConfig } from "@/config/server/server.config";
import { type SystemResourcesService, systemResourcesService } from "@/config/system-resources.service";
import type { AggregatedMetadata } from "@/plugins/capabilities/metadata-aggregator.service";
import type {
	ProviderDetails,
	ProviderEpisodeDetails,
	ProviderPersonDetails,
	ProviderSeasonDetails,
} from "@/plugins/capabilities/provider.service";
import { MIB } from "@/utils/bytes/bytes.utils";
import { estimateJsonHeapBytes } from "@/utils/cache/memory-cache/heap-weight.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";

const PROVIDER_CACHE_COUNT = 7;

/** Per-cache byte budget: 1 MiB per GiB, 2 MiB at 2 GiB and 8 MiB at 8 GiB. */
export function providerCacheByteBudget(resources: Pick<SystemResourcesService, "getRamScaled">): number {
	return resources.getRamScaled(MIB, MIB, 8 * MIB);
}

/**
 * Every provider-scoped result cache shares one TTL and one total entry budget,
 * and one lifetime: entries are keyed by the ordered-provider list + registry
 * generation, so priority changes and reloads miss the cache naturally.
 */
export class ProviderResultCaches {
	readonly details: MemoryCache<ProviderDetails[]>;
	readonly aggregatedDetails: MemoryCache<AggregatedMetadata>;
	readonly season: MemoryCache<ProviderSeasonDetails[]>;
	readonly episode: MemoryCache<ProviderEpisodeDetails[]>;
	readonly person: MemoryCache<ProviderPersonDetails[]>;
	readonly discovery: MemoryCache<ProviderDiscoveryResult>;
	readonly genres: MemoryCache<ProviderResultGenre[]>;

	constructor(resources: Pick<SystemResourcesService, "getRamScaled"> = systemResourcesService) {
		const options = providerCacheOptions(resources);
		this.details = new MemoryCache<ProviderDetails[]>({ ...options, name: "provider-details" });
		this.aggregatedDetails = new MemoryCache<AggregatedMetadata>({ ...options, name: "provider-aggregated-details" });
		this.season = new MemoryCache<ProviderSeasonDetails[]>({ ...options, name: "provider-season" });
		this.episode = new MemoryCache<ProviderEpisodeDetails[]>({ ...options, name: "provider-episode" });
		this.person = new MemoryCache<ProviderPersonDetails[]>({ ...options, name: "provider-person" });
		this.discovery = new MemoryCache<ProviderDiscoveryResult>({ ...options, name: "provider-discovery" });
		this.genres = new MemoryCache<ProviderResultGenre[]>({ ...options, name: "provider-genres" });
	}

	destroyAll(): void {
		this.details.destroy();
		this.aggregatedDetails.destroy();
		this.season.destroy();
		this.episode.destroy();
		this.person.destroy();
		this.discovery.destroy();
		this.genres.destroy();
	}
}

function providerCacheOptions(resources: Pick<SystemResourcesService, "getRamScaled">) {
	return {
		// TTL captured at construction; server restart applies TTL setting changes.
		ttlMs: serverConfig.plugins.providers.detailsCacheTtlMs,
		// The server setting is a total across these caches, not a per-cache limit.
		maxSize: Math.max(1, Math.floor(serverConfig.plugins.providers.detailsCacheMaxSize / PROVIDER_CACHE_COUNT)),
		// Entries count alone cannot bound provider payloads: one details payload
		// carries overview strings of tens of kB. Cap the heap too, so a low-RAM
		// host cannot be pushed into swap by a few large provider results.
		maxWeight: providerCacheByteBudget(resources),
		weigh: estimateJsonHeapBytes,
		// A provider that never answers must release the in-flight entry so a
		// later lookup can retry instead of joining the same dead promise.
		loadTimeoutMs: serverConfig.plugins.providers.requestTimeoutMs,
	};
}

let caches = new ProviderResultCaches();

/** The live provider result caches. */
export function providerCaches(): ProviderResultCaches {
	return caches;
}

/**
 * Replaces the result caches. Their TTL is read when they are built, so a changed
 * `plugins.providers.detailsCacheTtlMs` takes effect only through fresh caches.
 */
export function resetProviderCaches(): void {
	// Tear down in-flight loads too: a load from the old TTL generation must not
	// land in a cache no one reads (and keep its admin-stats registration alive).
	caches.destroyAll();
	caches = new ProviderResultCaches();
}
