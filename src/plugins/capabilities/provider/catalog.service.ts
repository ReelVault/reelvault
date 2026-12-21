import type {
	MetadataProvider,
	ProviderDiscoveryRequest,
	ProviderDiscoveryResult,
	ProviderMediaType,
	ProviderResultGenre,
} from "@reelvault/sdk/plugin";

import { serverConfig } from "@/config/server/server.config";
import { pluginRegistry } from "@/plugins/lifecycle/plugin.registry";
import { withTimeout } from "@/utils/async/promise.utils";
import { errorMessage } from "@/utils/errors/domain.errors";
import { CATALOG_IMAGE_TYPES } from "@/utils/images/image-storage.utils";

import { fetchFromEveryProvider } from "./fan-out.service";
import { providerCaches } from "./inflight.cache";
import { discoveryCacheKey } from "./match-ranking.utils";
import { getProviderKey, providerLog, resolveProviders } from "./provider-lookup.utils";
import type { CatalogProviderImage, ProviderPersonDetails, ProviderResultCache } from "./provider.types";

/**
 * Walks providers in priority order and returns the first result `isPositive`
 * accepts, caching it under `cacheKey`. A provider without the capability
 * (fetchOne resolves to undefined) is skipped; a provider that throws is
 * reported through `onError` and skipped. Negative results are never cached,
 * so a temporarily down provider recovers on the next call.
 */
async function firstProviderResult<TResult>(
	providerId: string | undefined,
	slot: { cacheKey: string; cache: ProviderResultCache<TResult> },
	fetchOne: (provider: MetadataProvider) => Promise<TResult | undefined>,
	isPositive: (result: TResult) => boolean,
	onError: (provider: MetadataProvider, error: unknown) => void,
): Promise<TResult | null> {
	const { cacheKey, cache } = slot;
	const cached = cache.get(cacheKey);
	if (cached) return cached;

	for (const provider of await resolveProviders(providerId)) {
		try {
			const result = await fetchOne(provider);
			if (result !== undefined && isPositive(result)) {
				cache.set(cacheKey, result);

				return result;
			}
		} catch (error) {
			onError(provider, error);
		}
	}

	return null;
}

/**
 * Curated discovery feed (trending/popular/upcoming/…). Resolves through the
 * enabled providers in priority order and returns the first provider that
 * supports the category and yields items. Positive results are cached; a
 * miss is retried on the next call so a temporarily down provider recovers.
 */
export async function discover(request: ProviderDiscoveryRequest): Promise<ProviderDiscoveryResult | null> {
	const cacheKey = discoveryCacheKey(request);

	return await firstProviderResult(
		request.providerId,
		{ cacheKey, cache: providerCaches().discovery },
		async (provider) => {
			const page = await provider.discover?.(request);

			return page ? { providerId: provider.id, ...page } : undefined;
		},
		(result) => result.items.length > 0,
		(provider, error) =>
			providerLog.logger.warn("Metadata provider discovery failed, trying next provider", {
				providerId: provider.id,
				category: request.category,
				error: errorMessage(error),
			}),
	);
}

/** Genre catalogue from the first enabled provider that exposes it. */
export async function getGenres(type: ProviderMediaType, providerId?: string): Promise<ProviderResultGenre[]> {
	const cacheKey = `genres:${providerId ?? "*"}:${type}`;
	const genres = await firstProviderResult(
		providerId,
		{ cacheKey, cache: providerCaches().genres },
		(provider) => Promise.resolve(provider.getGenres?.(type)),
		(result) => result.length > 0,
		(provider, error) =>
			providerLog.logger.warn("Metadata provider genre lookup failed, trying next provider", {
				providerId: provider.id,
				type,
				error: errorMessage(error),
			}),
	);

	return genres ?? [];
}

/** Fetches selectable artwork from one provider without changing persisted metadata. */
export async function fetchImagesByProvider(
	providerId: string,
	type: "movie" | "tv_show",
	externalId: string,
): Promise<CatalogProviderImage[]> {
	const provider = pluginRegistry.getProvider(providerId);
	if (!provider?.getImages) return [];

	try {
		const images: CatalogProviderImage[] = await withTimeout(
			provider.getImages(type, externalId),
			serverConfig.plugins.providers.requestTimeoutMs,
			`provider ${provider.id} images`,
		);

		return images.filter((image) => Boolean(image.url) && CATALOG_IMAGE_TYPES.includes(image.type));
	} catch (error) {
		providerLog.logger.error(`Provider ${providerId} image lookup failed`, error);

		return [];
	}
}

/** A person's biography from every provider, in the requested language (the provider's default when none is given). */
export async function fetchPerson(externalId: string, language?: string): Promise<ProviderPersonDetails[]> {
	const providerKey = await getProviderKey();
	// The language is part of the key: two libraries in different languages must not share one biography.
	const key = `${providerKey}:${language ?? ""}:${externalId}`;

	return await providerCaches().person.getOrSet(key, () =>
		fetchFromEveryProvider(async (provider) => {
			if (typeof provider.getPersonDetails === "function") {
				return await provider.getPersonDetails(externalId, language ? { language } : undefined);
			}

			return null;
		}),
	);
}
