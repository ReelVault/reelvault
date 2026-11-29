import { afterEach, describe, expect, test } from "bun:test";
import { clearDefaultFacetCache, clearDefaultFacetCacheForProfile, defaultFacetCache, defaultFacetCacheKey } from "./facets.cache";

afterEach(() => clearDefaultFacetCache());

describe("default facet cache keys", () => {
	test("treats the same filters written in a different order as one entry", () => {
		const first = defaultFacetCacheKey({ libraryIds: "lib-1", type: "movie" }, "profile-1");
		const second = defaultFacetCacheKey({ type: "movie", libraryIds: "lib-1" }, "profile-1");

		expect(second).toBe(first);
	});

	test("a profile write drops only that profile's facet entries", () => {
		const mine = defaultFacetCacheKey({ type: "movie" }, "profile-1");
		const other = defaultFacetCacheKey({ type: "movie" }, "profile-2");
		defaultFacetCache.set(mine, {});
		defaultFacetCache.set(other, {});

		clearDefaultFacetCacheForProfile("profile-1");

		expect(defaultFacetCache.get(mine)).toBeNull();
		expect(defaultFacetCache.get(other)).toEqual({});
	});
});
