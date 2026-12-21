import { afterEach, describe, expect, test } from "bun:test";

import { SystemResourcesService } from "@/config/system-resources.service";

import {
	clearDefaultFacetCache,
	clearDefaultFacetCacheForProfile,
	createDefaultFacetCache,
	defaultFacetCache,
	defaultFacetCacheKey,
	facetCacheByteBudget,
} from "./facets.cache";

afterEach(() => clearDefaultFacetCache());

describe("facet cache keys", () => {
	test("treats the same filters written in a different order as one entry", () => {
		const first = defaultFacetCacheKey({ libraryIds: "lib-1", type: "movie" }, "profile-1", ["genre"]);
		const second = defaultFacetCacheKey({ type: "movie", libraryIds: "lib-1" }, "profile-1", ["genre"]);

		expect(first).toBe('profile-1:{"libraryIds":"lib-1","type":"movie"}:genre');
		expect(second).toBe('profile-1:{"libraryIds":"lib-1","type":"movie"}:genre');
	});

	test("keeps different facet sets for the same filters and profile in separate entries", () => {
		const genreKey = defaultFacetCacheKey({ type: "movie" }, "profile-1", ["genre"]);
		const resolutionKey = defaultFacetCacheKey({ type: "movie" }, "profile-1", ["resolution"]);
		defaultFacetCache.set(genreKey, { genre: { action: { value: "action", count: 2, exhaustive: true } } });
		defaultFacetCache.set(resolutionKey, { resolution: { "1080p": { value: "1080p", count: 3, exhaustive: true } } });

		expect(genreKey).toBe('profile-1:{"type":"movie"}:genre');
		expect(resolutionKey).toBe('profile-1:{"type":"movie"}:resolution');
		expect(defaultFacetCache.get(genreKey)).toEqual({ genre: { action: { value: "action", count: 2, exhaustive: true } } });
		expect(defaultFacetCache.get(resolutionKey)).toEqual({ resolution: { "1080p": { value: "1080p", count: 3, exhaustive: true } } });
	});

	test("treats a different facet order as a different entry", () => {
		expect(defaultFacetCacheKey({ type: "movie" }, "profile-1", ["genre", "year"])).toBe('profile-1:{"type":"movie"}:genre,year');
		expect(defaultFacetCacheKey({ type: "movie" }, "profile-1", ["year", "genre"])).toBe('profile-1:{"type":"movie"}:year,genre');
	});

	test("a profile write drops only that profile's facet entries", () => {
		const mine = defaultFacetCacheKey({ type: "movie" }, "profile-1", ["genre"]);
		const other = defaultFacetCacheKey({ type: "movie" }, "profile-2", ["genre"]);
		defaultFacetCache.set(mine, {});
		defaultFacetCache.set(other, {});

		clearDefaultFacetCacheForProfile("profile-1");

		expect(defaultFacetCache.get(mine)).toBeNull();
		expect(defaultFacetCache.get(other)).toEqual({});
	});
});

// Each one-bucket entry below weighs 142 bytes (hand-counted from the JSON heap
// token constants): outer key 16 + facet key 18 + leaf object 100 (its braces
// included) + the two outer brace pairs 8. All three bucket names are six
// characters so the three entries weigh the same.
describe("facet cache byte budget", () => {
	test("evicts the oldest entry once a third 142-byte entry crosses a 284-byte budget", () => {
		const cache = createDefaultFacetCache({ getRamScaled: () => 284 });
		const action = { genre: { action: { value: "action", count: 2, exhaustive: true } } };
		const comedy = { genre: { comedy: { value: "comedy", count: 4, exhaustive: true } } };
		const horror = { genre: { horror: { value: "horror", count: 6, exhaustive: true } } };

		cache.set("first", action);
		cache.set("second", comedy);
		cache.set("third", horror);

		expect(cache.get("first")).toBeNull();
		expect(cache.get("second")).toEqual(comedy);
		expect(cache.get("third")).toEqual(horror);
		cache.destroy();
	});

	test("evicts the oldest entry when two 142-byte entries cross a 283-byte budget", () => {
		const cache = createDefaultFacetCache({ getRamScaled: () => 283 });
		const action = { genre: { action: { value: "action", count: 2, exhaustive: true } } };
		const comedy = { genre: { comedy: { value: "comedy", count: 4, exhaustive: true } } };

		cache.set("first", action);
		cache.set("second", comedy);

		expect(cache.get("first")).toBeNull();
		expect(cache.get("second")).toEqual(comedy);
		cache.destroy();
	});

	test("scales the byte budget with installed RAM and caps it", () => {
		const atGiB = (gib: number) => new SystemResourcesService({ totalMemoryKiB: () => gib * 1024 * 1024 });

		expect(facetCacheByteBudget(atGiB(0.5))).toBe(8_388_608);
		expect(facetCacheByteBudget(atGiB(1))).toBe(16_777_216);
		expect(facetCacheByteBudget(atGiB(2))).toBe(33_554_432);
		expect(facetCacheByteBudget(atGiB(4))).toBe(67_108_864);
		expect(facetCacheByteBudget(atGiB(32))).toBe(67_108_864);
		expect(facetCacheByteBudget(new SystemResourcesService({ totalMemoryKiB: () => undefined }))).toBe(16_777_216);
	});
});
