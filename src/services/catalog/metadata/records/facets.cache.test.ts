import { afterEach, describe, expect, test } from "bun:test";
import { clearDefaultFacetCache, clearDefaultFacetCacheForProfile, defaultFacetCache, defaultFacetCacheKey } from "./facets.cache";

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
