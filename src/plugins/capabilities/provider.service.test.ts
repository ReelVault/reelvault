import { afterEach, expect, test } from "bun:test";

import type { MetadataProvider, PluginManifest, PluginRuntime, ReelVaultPlugin } from "@reelvault/sdk/plugin";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { pluginRegistry } from "@/plugins/lifecycle/plugin.registry";

import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { metadataProviderSettingsService } from "./metadata-provider-settings.service";
import { providerService } from "./provider.service";

const db = useTestDatabase();
const plugin: ReelVaultPlugin = { setup: async () => undefined };
const manifest: PluginManifest = {
	id: "provider-link-test-plugin",
	name: "Provider link test plugin",
	version: "1.0.0",
	entry: "./dist/index.js",
	capabilities: ["metadataProvider"],
};

function createProvider(id: string, overrides: Partial<MetadataProvider> = {}): MetadataProvider {
	return {
		id,
		name: id,
		version: "1.0.0",
		initialize: async () => undefined,
		search: async () => [],
		getDetails: async () => null,
		getSeasonDetails: async () => null,
		getEpisodeDetails: async () => null,
		...overrides,
	};
}

function registerProviders(providers: MetadataProvider[]): void {
	const runtime: PluginRuntime = {
		manifest,
		plugin,
		state: "discovered",
		providerIds: providers.map((provider) => provider.id),
		subtitleProviderIds: [],
		analyzerIds: [],
		jobNames: [],
	};
	pluginRegistry.register(runtime, providers);
	pluginRegistry.enable(manifest.id);
	metadataProviderSettingsService.invalidateCache();
}

afterEach(() => {
	pluginRegistry.clear();
	metadataProviderSettingsService.invalidateCache();
});

test("queries each linked provider with its own external id, ordered by priority", async () => {
	const calls: Array<{ providerId: string; externalId: string; season: number }> = [];
	registerProviders([
		createProvider("a-provider", {
			getSeasonDetails: (externalId, seasonNumber) => {
				calls.push({ providerId: "a-provider", externalId, season: seasonNumber });

				return Promise.resolve({ externalId, seasonNumber, name: `A season ${seasonNumber}` });
			},
		}),
		createProvider("b-provider", {
			getSeasonDetails: (externalId, seasonNumber) => {
				calls.push({ providerId: "b-provider", externalId, season: seasonNumber });

				return Promise.resolve({ externalId, seasonNumber, name: `B season ${seasonNumber}` });
			},
		}),
	]);

	const results = await providerService.fetchSeasonFromLinks(
		[
			{ providerId: "b-provider", externalId: "b-ext" },
			{ providerId: "a-provider", externalId: "a-ext" },
		],
		2,
	);

	expect(calls).toEqual([
		{ providerId: "a-provider", externalId: "a-ext", season: 2 },
		{ providerId: "b-provider", externalId: "b-ext", season: 2 },
	]);
	expect(results.map((result) => result.provider)).toEqual(["a-provider", "b-provider"]);
});

test("returns the episode from the linked provider that has it, using that provider's own external id", async () => {
	const calls: Array<{ providerId: string; externalId: string; season: number; episode: number }> = [];
	registerProviders([
		createProvider("a-provider", {
			getEpisodeDetails: (externalId, seasonNumber, episodeNumber) => {
				calls.push({ providerId: "a-provider", externalId, season: seasonNumber, episode: episodeNumber });

				return Promise.resolve({ externalId, seasonNumber, episodeNumber, name: `A episode ${episodeNumber}` });
			},
		}),
		createProvider("b-provider", {
			getEpisodeDetails: async () => null,
		}),
	]);

	const results = await providerService.fetchEpisodeFromLinks(
		[
			{ providerId: "b-provider", externalId: "b-ext" },
			{ providerId: "a-provider", externalId: "a-ext" },
		],
		3,
		4,
	);

	expect(calls).toEqual([{ providerId: "a-provider", externalId: "a-ext", season: 3, episode: 4 }]);
	expect(results).toHaveLength(1);
	expect(results[0]?.provider).toBe("a-provider");
});

test("fetchSeasonByProvider resolves one provider directly and caches the result", async () => {
	const calls: string[] = [];
	registerProviders([
		createProvider("a-provider", {
			getSeasonDetails: (externalId, seasonNumber) => {
				calls.push(`${externalId}:${seasonNumber}`);

				return Promise.resolve({ externalId, seasonNumber, name: `A season ${seasonNumber}` });
			},
		}),
	]);

	const first = await providerService.fetchSeasonByProvider("a-provider", "a-ext", 1);
	const cached = await providerService.fetchSeasonByProvider("a-provider", "a-ext", 1);
	const missing = await providerService.fetchSeasonByProvider("unknown-provider", "a-ext", 1);

	expect(first?.name).toBe("A season 1");
	expect(cached?.name).toBe("A season 1");
	expect(calls).toEqual(["a-ext:1"]);
	expect(missing).toBeNull();
});

test("fetchSeasonByProvider caches misses without re-hitting the provider", async () => {
	const calls: string[] = [];
	registerProviders([
		createProvider("a-provider", {
			getSeasonDetails: (externalId, seasonNumber) => {
				calls.push(`${externalId}:${seasonNumber}`);

				return Promise.resolve(null);
			},
		}),
	]);

	const first = await providerService.fetchSeasonByProvider("a-provider", "a-ext", 7);
	const cached = await providerService.fetchSeasonByProvider("a-provider", "a-ext", 7);

	expect(first).toBeNull();
	expect(cached).toBeNull();
	expect(calls).toEqual(["a-ext:7"]);
});

test("discover returns the first provider with items and caches only positive results", async () => {
	const calls: string[] = [];
	registerProviders([
		createProvider("a-provider", {
			discover: () => {
				calls.push("a");

				return Promise.resolve({ items: [], page: 1, totalPages: 0, totalResults: 0 });
			},
		}),
		createProvider("b-provider", {
			discover: () => {
				calls.push("b");

				return Promise.resolve({
					items: [{ externalId: "b-1", title: "B title", releaseDate: "2024-01-01" }],
					page: 1,
					totalPages: 1,
					totalResults: 1,
				});
			},
		}),
	]);

	const first = await providerService.discover({ type: "movie", category: "trending" });
	expect(first).toMatchObject({ providerId: "b-provider", items: [{ externalId: "b-1" }] });

	// Positive result cached — no provider is asked again.
	await expect(providerService.discover({ type: "movie", category: "trending" })).resolves.toEqual(first);
	expect(calls).toEqual(["a", "b"]);

	// providerId narrows the walk; the miss is not cached.
	await expect(providerService.discover({ type: "movie", category: "trending", providerId: "a-provider" })).resolves.toBeNull();
	expect(calls).toEqual(["a", "b", "a"]);
});

test("discover falls through a failing provider to the next one", async () => {
	const calls: string[] = [];
	registerProviders([
		createProvider("a-provider", {
			discover: () => {
				calls.push("a");

				return Promise.reject(new Error("provider down"));
			},
		}),
		createProvider("b-provider", {
			discover: () => {
				calls.push("b");

				return Promise.resolve({
					items: [{ externalId: "b-1", title: "B title", releaseDate: "2024-01-01" }],
					page: 1,
					totalPages: 1,
					totalResults: 1,
				});
			},
		}),
	]);

	await expect(providerService.discover({ type: "movie", category: "popular" })).resolves.toMatchObject({ providerId: "b-provider" });
	expect(calls).toEqual(["a", "b"]);
});

test("getGenres skips providers without the capability and caches the first non-empty catalogue", async () => {
	const calls: string[] = [];
	registerProviders([
		createProvider("a-provider"),
		createProvider("b-provider", {
			getGenres: () => {
				calls.push("b");

				return Promise.resolve([]);
			},
		}),
		createProvider("c-provider", {
			getGenres: () => {
				calls.push("c");

				return Promise.resolve([{ id: "28", name: "Action" }]);
			},
		}),
	]);

	const genres = await providerService.getGenres("movie");
	expect(genres).toEqual([{ id: "28", name: "Action" }]);

	// The empty catalogue was not cached; the positive one was.
	await expect(providerService.getGenres("movie")).resolves.toEqual(genres);
	expect(calls).toEqual(["b", "c"]);

	// providerId narrows to the empty provider; that miss is retried, not cached.
	await expect(providerService.getGenres("movie", "b-provider")).resolves.toEqual([]);
	await expect(providerService.getGenres("movie", "b-provider")).resolves.toEqual([]);
	expect(calls).toEqual(["b", "c", "b", "b"]);
});

test("the aggregated lookup is cached per metadata language, so a language change yields fresh results", async () => {
	const languages: Array<string | undefined> = [];
	registerProviders([
		createProvider("lang-provider", {
			search: () =>
				Promise.resolve([
					{ externalId: "ext-1", title: "Cache Language Movie", releaseDate: "2001-01-01", popularity: 10, voteCount: 100 },
				]),
			getDetails: (_type, externalId, options) => {
				languages.push(options?.language);

				return Promise.resolve({ externalId, title: "Cache Language Movie", releaseDate: "2001-01-01" });
			},
		}),
	]);
	const identity = { title: "Cache Language Movie", type: "movie" as const, year: 2001 };

	await providerService.fetchAggregatedDetails("movie", identity, { language: "pl" });
	await providerService.fetchAggregatedDetails("movie", identity, { language: "pl" });
	await providerService.fetchAggregatedDetails("movie", identity, { language: "en" });

	expect(languages).toEqual(["pl", "en"]);
});

test("an exact-id lookup is refetched after the provider is reloaded with a new implementation", async () => {
	const reloadable = (title: string) =>
		createProvider("reload-provider", {
			getDetails: (_type, externalId) => Promise.resolve({ externalId, title, releaseDate: "2003-01-01" }),
		});
	registerProviders([reloadable("Before reload")]);

	await expect(providerService.fetchAggregatedDetailsByProvider("reload-provider", "movie", "ext-reload")).resolves.toMatchObject({
		metadata: { title: "Before reload" },
	});

	pluginRegistry.unregister(manifest.id);
	registerProviders([reloadable("After reload")]);

	await expect(providerService.fetchAggregatedDetailsByProvider("reload-provider", "movie", "ext-reload")).resolves.toMatchObject({
		metadata: { title: "After reload" },
	});
});

test("a library's provider order is part of the aggregated lookup key, so a reorder yields fresh results", async () => {
	const fetched: string[] = [];
	const provider = (id: string) =>
		createProvider(id, {
			search: () =>
				Promise.resolve([{ externalId: `${id}-title`, title: "Order Movie", releaseDate: "2002-01-01", popularity: 10, voteCount: 100 }]),
			getDetails: (_type, externalId) => {
				fetched.push(externalId);

				return Promise.resolve({ externalId, title: "Order Movie", releaseDate: "2002-01-01" });
			},
		});
	registerProviders([provider("order-a"), provider("order-b")]);
	const identity = { title: "Order Movie", type: "movie" as const, year: 2002 };
	const [library] = await db
		.client()
		.insert(schema.libraries)
		.values({ name: "Order library", type: "movies" })
		.returning({ id: schema.libraries.id });
	if (!library) throw new Error("The library should be inserted");
	const libraryId = library.id;

	await metadataProviderSettingsService.setLibraryOverrides(libraryId, [
		{ providerId: "order-a", priority: 1, enabled: true },
		{ providerId: "order-b", priority: 2, enabled: true },
	]);
	await providerService.fetchAggregatedDetails("movie", identity, { libraryId, language: "pl" });

	await metadataProviderSettingsService.setLibraryOverrides(libraryId, [
		{ providerId: "order-a", priority: 2, enabled: true },
		{ providerId: "order-b", priority: 1, enabled: true },
	]);
	await providerService.fetchAggregatedDetails("movie", identity, { libraryId, language: "pl" });

	// Each uncached lookup asks both providers once, so the reordered lookup is not served from the first cache entry.
	expect(fetched.toSorted()).toEqual(["order-a-title", "order-a-title", "order-b-title", "order-b-title"]);
});

test("fetchDetailsByProvider passes the requested metadata language to the provider", async () => {
	const hints: unknown[] = [];
	registerProviders([
		createProvider("lang-provider", {
			getDetails: (_type, _externalId, requestHints) => {
				hints.push(requestHints);

				return Promise.resolve(null);
			},
		}),
	]);

	await providerService.fetchDetailsByProvider("lang-provider", "movie", "42", { language: "pl" });
	await providerService.fetchDetailsByProvider("lang-provider", "movie", "42");

	expect(hints).toEqual([{ language: "pl" }, undefined]);
});

test("fetchPerson keys its cache by the external id so two people do not share a result", async () => {
	providerService.resetCaches();
	const fetched: string[] = [];
	registerProviders([
		createProvider("person-provider", {
			getPersonDetails: (externalId) => {
				fetched.push(externalId);

				return Promise.resolve({ externalId, name: `Person ${externalId}` });
			},
		}),
	]);

	const first = await providerService.fetchPerson("person-a");
	const second = await providerService.fetchPerson("person-b");

	expect(first[0]?.metadata.name).toBe("Person person-a");
	expect(second[0]?.metadata.name).toBe("Person person-b");
	expect(fetched).toEqual(["person-a", "person-b"]);
});

test("fetchDetailsByLocalIdentifiers returns the matched provider's normalized details", async () => {
	registerProviders([
		createProvider("tmdb", {
			getDetailsByExternalIds: (_type, identifiers) =>
				Promise.resolve({ externalId: identifiers.tmdb ?? "", title: "  Local Movie  ", releaseDate: "2020-01-01" }),
		}),
	]);

	const details = await providerService.fetchDetailsByLocalIdentifiers("movie", { tmdb: "ext-1" });

	expect(details).toMatchObject([{ provider: "tmdb", metadata: { externalId: "ext-1", title: "Local Movie", cast: [] } }]);
});

test("search rejects an id lookup that supplies only one half of the pair", async () => {
	await expect(providerService.search({ type: "movie", providerId: "tmdb" })).rejects.toMatchObject({
		category: "validation",
		code: "provider.search_id_incomplete",
	});
	await expect(providerService.search({ type: "movie", externalId: "ext-1" })).rejects.toMatchObject({
		category: "validation",
		code: "provider.search_id_incomplete",
	});
});

test("search rejects a lookup with neither a title nor an id pair", async () => {
	await expect(providerService.search({ type: "movie" })).rejects.toMatchObject({
		category: "validation",
		code: "provider.search_query_missing",
	});
});

test("fetchSeasonFromLinks requests the season in the caller's language", async () => {
	providerService.resetCaches();
	registerProviders([
		createProvider("lang-provider", {
			getSeasonDetails: (_externalId, seasonNumber, hints) =>
				Promise.resolve({ externalId: "s1", seasonNumber, name: hints?.language ?? "no-language" }),
		}),
	]);

	const results = await providerService.fetchSeasonFromLinks([{ providerId: "lang-provider", externalId: "s1" }], 1, "pl");

	expect(results[0]?.metadata.name).toBe("pl");
});

test("fetchEpisodeFromLinks requests the episode in the caller's language", async () => {
	providerService.resetCaches();
	registerProviders([
		createProvider("lang-provider", {
			getEpisodeDetails: (_externalId, seasonNumber, episodeNumber, hints) =>
				Promise.resolve({ externalId: "e1", seasonNumber, episodeNumber, name: hints?.language ?? "no-language" }),
		}),
	]);

	const results = await providerService.fetchEpisodeFromLinks([{ providerId: "lang-provider", externalId: "e1" }], 1, 2, "pl");

	expect(results[0]?.metadata.name).toBe("pl");
});

test("title search passes the requested language to the provider", async () => {
	providerService.resetCaches();
	registerProviders([
		createProvider("lang-provider", {
			search: (_type, _query, _year, hints) =>
				Promise.resolve([{ externalId: hints?.language ?? "no-language", title: "Language Movie", releaseDate: "2020-01-01" }]),
			getDetails: (_type, externalId) => Promise.resolve({ externalId, title: "Language Movie", releaseDate: "2020-01-01" }),
		}),
	]);

	const result = await providerService.fetchAggregatedDetails(
		"movie",
		{ type: "movie", title: "Language Movie", year: 2020 },
		{ language: "pl" },
	);

	expect(result?.providers[0]?.externalId).toBe("pl");
});
