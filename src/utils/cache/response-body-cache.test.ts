import { afterEach, describe, expect, setSystemTime, test } from "bun:test";

import { SystemResourcesService } from "@/config/system-resources.service";
import { MIB } from "@/utils/bytes/bytes.utils";
import { cacheRegistrySnapshot } from "@/utils/cache/memory-cache/cache-registry.registry";

import { checkProperty, custom } from "../../../tests/helpers/property.helper";
import {
	type CachedResponseBody,
	CATALOG_LIST_PATH_PREFIXES,
	createResponseBodyCache,
	getCachedResponseBody,
	invalidateProfileResponseBodies,
	invalidateProgressResponseBodies,
	invalidateResponseBodies,
	invalidateResponseBodiesForPathPrefixes,
	responseBodyCacheBudget,
	responseBodyCacheTtlMs,
	responseBodyEpoch,
	responseCacheKey,
	setCachedResponseBody,
	setEtagResponseBody,
	weighResponseBody,
} from "./response-body.cache";

/** Fixed instant for tests that assert a stored expiry. */
const FIXED_NOW_MS = new Date("2026-01-01T00:00:00.000Z").getTime();
const ONE_HOUR_MS = 60 * 60_000;

function storedBodyCount(): number | undefined {
	return cacheRegistrySnapshot().find((cache) => cache.name === "api.responseBody")?.entries;
}

// `expiresAt` comes from the clock, so a test keeps the entry it stores and compares against that same object.
function entry(): CachedResponseBody {
	return { etag: "e", body: new TextEncoder().encode("{}"), bodyByteLength: 2, expiresAt: Date.now() + 60_000, encoded: new Map() };
}

function cacheKey(pathWithQuery: string): string {
	return responseCacheKey({ pathWithQuery, cookie: "c", profileId: "p", auth: "", apiKey: "" });
}

afterEach(() => {
	invalidateResponseBodies();
	setSystemTime();
});

// Golden keys: segment order is path, cookie, profile, auth, api key, and the
// credential segments are SHA-256 hex of their raw values (empty stays empty).
describe("responseCacheKey literal keys", () => {
	const cases: ReadonlyArray<{
		name: string;
		parts: { pathWithQuery: string; cookie: string; profileId: string; auth: string; apiKey: string };
		expected: string;
	}> = [
		{
			name: "every segment empty",
			parts: { pathWithQuery: "", cookie: "", profileId: "", auth: "", apiKey: "" },
			expected: "\u0000\u0000\u0000\u0000",
		},
		{
			name: "distinct single-letter segments",
			parts: { pathWithQuery: "p", cookie: "c", profileId: "pr", auth: "a", apiKey: "k" },
			expected:
				"p\u00002e7d2c03a9507ae265ecf5b5356885a53393a2029d241394997265a1a25aefc6\u0000pr\u0000ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb\u00008254c329a92850f6d539dd376f4816ee2764517da5e0235514af433164480d7a",
		},
		{
			name: "every segment present",
			parts: {
				pathWithQuery: "/v1/items?page=2",
				cookie: "session=abc",
				profileId: "profile-1",
				auth: "Bearer token",
				apiKey: "machine-key",
			},
			expected:
				"/v1/items?page=2\u0000a47daa9671e781e941fe41c1fd65a2115d045c0f02f061b11e8511a512278a79\u0000profile-1\u0000b22ac30e61f624d5d9ecfaec62edc932976e15d2f1599809297f5422ed3b396b\u000007e9236af2ff422fe354b6152f4f57b73f956d59d8fa22632d3965259c1e1034",
		},
		{
			name: "an empty path with no auth or api key",
			parts: { pathWithQuery: "/", cookie: "c", profileId: "p", auth: "", apiKey: "" },
			expected: "/\u00002e7d2c03a9507ae265ecf5b5356885a53393a2029d241394997265a1a25aefc6\u0000p\u0000\u0000",
		},
		{
			name: "percent-encoded and repeated query parameters",
			parts: { pathWithQuery: "/v1/items/%20x?q=%C3%A9&tag=a&tag=b", cookie: "", profileId: "", auth: "Bearer t", apiKey: "" },
			expected:
				"/v1/items/%20x?q=%C3%A9&tag=a&tag=b\u0000\u0000\u000063a25a26464c310e30f3e4f90b7f2153a2aac6e236fd9d9e8782bd4139df0c26\u0000",
		},
		{
			name: "profile cookies in the cookie segment and a resolved profile",
			parts: {
				pathWithQuery: "/v1/me/playback-progress",
				cookie: "session=abc; current_profile_id=profile-1",
				profileId: "profile-9",
				auth: "",
				apiKey: "k",
			},
			expected:
				"/v1/me/playback-progress\u0000f56184744ed2778fbed0d15b77b36914d3d1683eb9fd1ef44a749acff5ed828d\u0000profile-9\u0000\u00008254c329a92850f6d539dd376f4816ee2764517da5e0235514af433164480d7a",
		},
	];

	test.each(cases)("builds the literal key for $name", ({ parts, expected }) => {
		expect(responseCacheKey(parts)).toBe(expected);
	});

	test("keeps raw credentials out of the stored key while identical requests share one key", () => {
		const parts = {
			pathWithQuery: "/v1/items?page=2",
			cookie: "better-auth.session_token=raw-session-secret",
			profileId: "profile-1",
			auth: "Bearer raw-auth-secret",
			apiKey: "raw-api-secret",
		};

		const key = responseCacheKey(parts);

		expect(key).not.toContain("raw-session-secret");
		expect(key).not.toContain("raw-auth-secret");
		expect(key).not.toContain("raw-api-secret");
		expect(responseCacheKey(parts)).toBe(key);
		expect(key.startsWith("/v1/items?page=2\u0000")).toBe(true);
	});
});

describe("cache entries", () => {
	test("clamps the route TTL to five minutes", () => {
		expect(responseBodyCacheTtlMs(60)).toBe(60_000);
		expect(responseBodyCacheTtlMs(300)).toBe(300_000);
		expect(responseBodyCacheTtlMs(600)).toBe(300_000);
		expect(responseBodyCacheTtlMs(0)).toBe(0);
	});

	test("returns a live entry and drops an expired one", () => {
		const live = entry();
		setCachedResponseBody(cacheKey("/v1/live"), live);
		const expired = { ...entry(), expiresAt: Date.now() - 1 };
		setCachedResponseBody(cacheKey("/v1/expired"), expired);

		expect(getCachedResponseBody(cacheKey("/v1/live"))).toEqual(live);
		expect(getCachedResponseBody(cacheKey("/v1/expired"))).toBeUndefined();
		expect(getCachedResponseBody(cacheKey("/v1/expired"))).toBeUndefined();
	});

	test("serves an entry until its expiry instant has passed", () => {
		const key = cacheKey("/v1/boundary");
		setCachedResponseBody(key, { ...entry(), expiresAt: FIXED_NOW_MS });

		setSystemTime(new Date(FIXED_NOW_MS));
		expect(getCachedResponseBody(key)).toMatchObject({ expiresAt: FIXED_NOW_MS });

		setSystemTime(new Date(FIXED_NOW_MS + 1));
		expect(getCachedResponseBody(key)).toBeUndefined();
	});

	test("sweeps an expired body out of memory when a later write runs the sweep", () => {
		invalidateResponseBodies();
		const base = Date.now() + ONE_HOUR_MS;
		setSystemTime(new Date(base));
		setCachedResponseBody(cacheKey("/v1/swept"), { ...entry(), expiresAt: base + 1_000 });

		setSystemTime(new Date(base + 120_000));
		setCachedResponseBody(cacheKey("/v1/fresh"), entry());

		expect(storedBodyCount()).toBe(1);
	});

	test("caches an etag body for ten seconds", () => {
		setSystemTime(new Date(FIXED_NOW_MS));
		const key = cacheKey("/v1/etag-ttl");

		setEtagResponseBody(key, "body", "etag");

		expect(getCachedResponseBody(key)?.expiresAt).toBe(FIXED_NOW_MS + 10_000);
	});

	test("caches etag bodies under the size cap and skips oversized ones", () => {
		const oversized = "x".repeat(524_289);
		const atCap = "x".repeat(524_288);
		const key = cacheKey("/v1/etag");

		setEtagResponseBody(key, oversized, "oversized");
		expect(getCachedResponseBody(key)).toBeUndefined();

		setEtagResponseBody(key, atCap, "at-cap");
		const stored = getCachedResponseBody(key);
		expect(stored?.etag).toBe("at-cap");
		expect(stored?.body).toEqual(new TextEncoder().encode(atCap));
	});

	test("evicts the oldest entry once the count cap is reached", () => {
		const stored = entry();
		for (let index = 0; index <= 8192; index++) setCachedResponseBody(cacheKey(`/v1/page/${index}`), stored);

		expect(getCachedResponseBody(cacheKey("/v1/page/0"))).toBeUndefined();
		expect(getCachedResponseBody(cacheKey("/v1/page/1"))).toEqual(stored);
	});

	test("invalidates only the requested profile", () => {
		const first = responseCacheKey({ pathWithQuery: "/v1/a", cookie: "c", profileId: "p1", auth: "", apiKey: "" });
		const second = responseCacheKey({ pathWithQuery: "/v1/b", cookie: "c", profileId: "p2", auth: "", apiKey: "" });
		const firstEntry = entry();
		const secondEntry = entry();
		setCachedResponseBody(first, firstEntry);
		setCachedResponseBody(second, secondEntry);

		invalidateProfileResponseBodies("p1");

		expect(getCachedResponseBody(first)).toBeUndefined();
		expect(getCachedResponseBody(second)).toEqual(secondEntry);
	});

	test("advances the epoch on a full flush", () => {
		const before = responseBodyEpoch();
		setCachedResponseBody(cacheKey("/v1/a"), entry());

		invalidateResponseBodies();

		expect(responseBodyEpoch()).toBe(before + 1);
		expect(getCachedResponseBody(cacheKey("/v1/a"))).toBeUndefined();
	});
});

describe("setEtagResponseBody stored bytes", () => {
	test("returns the stored bytes for a body under the cap", () => {
		const key = cacheKey("/v1/etag-bytes");
		const returned = setEtagResponseBody(key, '{"run":1}', '"etag-1"');

		expect(returned?.byteLength).toBe(9);
		expect(returned).toEqual(new TextEncoder().encode('{"run":1}'));
		expect(getCachedResponseBody(key)?.body).toEqual(new TextEncoder().encode('{"run":1}'));
	});

	test("returns undefined for bodies over the cap, by characters or by UTF-8 bytes", () => {
		const byCharacters = "x".repeat(524_289);
		// 300_000 characters but 600_000 UTF-8 bytes: over the cap once encoded.
		const byBytes = "é".repeat(300_000);
		const charsKey = cacheKey("/v1/etag-over-chars");
		const bytesKey = cacheKey("/v1/etag-over-bytes");

		expect(setEtagResponseBody(charsKey, byCharacters, "over-chars")).toBeUndefined();
		expect(setEtagResponseBody(bytesKey, byBytes, "over-bytes")).toBeUndefined();
		expect(getCachedResponseBody(charsKey)).toBeUndefined();
		expect(getCachedResponseBody(bytesKey)).toBeUndefined();
	});
});

describe("catalog list flushes", () => {
	const catalogLists = [
		"/v1/people?limit=20",
		"/v1/companies?limit=20",
		"/v1/genres?limit=20",
		"/v1/keywords?limit=20",
		"/v1/collections?limit=20",
	];

	test("a catalog flush drops those lists and keeps unrelated responses", () => {
		const profiles = entry();
		for (const path of catalogLists) setCachedResponseBody(cacheKey(path), entry());
		setCachedResponseBody(cacheKey("/v1/profiles"), profiles);

		invalidateResponseBodiesForPathPrefixes(CATALOG_LIST_PATH_PREFIXES);

		for (const path of catalogLists) expect(getCachedResponseBody(cacheKey(path))).toBeUndefined();
		expect(getCachedResponseBody(cacheKey("/v1/profiles"))).toEqual(profiles);
	});
});

describe("response body byte budget", () => {
	test("charges compressed variants alongside the uncompressed body", () => {
		const withVariants: CachedResponseBody = {
			etag: "e",
			body: new TextEncoder().encode("x".repeat(100)),
			bodyByteLength: 100,
			expiresAt: Date.now() + 60_000,
			encoded: new Map([["gzip", new Uint8Array(200)]]),
		};

		// (100 body bytes + 200 variant bytes) at the 11/10 heap factor, plus the 512-byte per-entry charge.
		expect(weighResponseBody(withVariants)).toBe(842);
		expect(weighResponseBody({ ...withVariants, encoded: new Map() })).toBe(622);
	});

	test("charges a fixed per-entry overhead on top of the byte charge", () => {
		const weigh = (bodyByteLength: number, encoded: Map<string, Uint8Array<ArrayBuffer>>): number =>
			weighResponseBody({ etag: "e", body: new Uint8Array(bodyByteLength), bodyByteLength, expiresAt: Date.now() + 60_000, encoded });

		// An empty body still retains its entry, wrappers and key: only the fixed charge remains.
		expect(weigh(0, new Map())).toBe(512);
		expect(weigh(2, new Map())).toBe(515);
		expect(weigh(220, new Map())).toBe(754);
		// (100 + 200 + 50) bytes at 11/10 is 385, plus the same fixed charge — the charge does not scale with variants.
		expect(
			weigh(
				100,
				new Map([
					["gzip", new Uint8Array(200)],
					["br", new Uint8Array(50)],
				]),
			),
		).toBe(897);
	});

	test("evicts the oldest body once compressed variants spend the byte budget", () => {
		// Each entry weighs (100 + 200) * 11/10 + 512 = 842, so a 900 budget holds only one.
		const cache = createResponseBodyCache({ maxWeight: 900, name: "api.responseBody.eviction-test" });
		const body = new TextEncoder().encode("x".repeat(100));
		const variants = (name: string) => new Map([[name, new Uint8Array(200)]]);
		cache.set("first", { etag: "first", body, bodyByteLength: 100, expiresAt: Date.now() + 60_000, encoded: variants("gzip") });
		const second = { etag: "second", body, bodyByteLength: 100, expiresAt: Date.now() + 60_000, encoded: variants("br") };
		cache.set("second", second);

		expect(cache.get("first")).toBeNull();
		expect(cache.get("second")?.etag).toBe("second");
		cache.destroy();
	});

	test("clamps the per-GiB policy to 16 and 128 MiB and halves the floor below 2 GiB", () => {
		const budget = (gib: number) => responseBodyCacheBudget(new SystemResourcesService({ totalMemoryKiB: () => gib * MIB }));

		expect(budget(1)).toBe(8_388_608);
		expect(budget(2)).toBe(16_777_216);
		expect(budget(8)).toBe(16_777_216);
		expect(budget(32)).toBe(67_108_864);
		expect(budget(64)).toBe(134_217_728);
	});
});

describe("invalidateResponseBodiesForPathPrefixes", () => {
	test("drops only matching request paths", () => {
		const metadataKey = cacheKey("/v1/test-prefix/metadata?page=1");
		const librariesKey = cacheKey("/v1/test-prefix/libraries");
		const settingsKey = cacheKey("/v1/test-prefix/admin/settings");
		const settings = entry();
		setCachedResponseBody(metadataKey, entry());
		setCachedResponseBody(librariesKey, entry());
		setCachedResponseBody(settingsKey, settings);

		invalidateResponseBodiesForPathPrefixes(["/v1/test-prefix/metadata", "/v1/test-prefix/libraries"]);

		expect(getCachedResponseBody(metadataKey)).toBeUndefined();
		expect(getCachedResponseBody(librariesKey)).toBeUndefined();
		expect(getCachedResponseBody(settingsKey)).toEqual(settings);
	});

	test("drops a single matching prefix and advances the epoch", () => {
		const before = responseBodyEpoch();
		const metadataKey = cacheKey("/v1/single-prefix/metadata?page=1");
		const settingsKey = cacheKey("/v1/single-prefix/admin/settings");
		const settings = entry();
		setCachedResponseBody(metadataKey, entry());
		setCachedResponseBody(settingsKey, settings);

		invalidateResponseBodiesForPathPrefixes(["/v1/single-prefix/metadata"]);

		expect(responseBodyEpoch()).toBe(before + 1);
		expect(getCachedResponseBody(metadataKey)).toBeUndefined();
		expect(getCachedResponseBody(settingsKey)).toEqual(settings);
	});

	test("leaves the epoch alone when no cached body matched", () => {
		const before = responseBodyEpoch();
		setCachedResponseBody(cacheKey("/v1/nomatch/profiles"), entry());

		invalidateResponseBodiesForPathPrefixes(["/v1/nomatch/metadata"]);

		expect(responseBodyEpoch()).toBe(before);
	});
});

describe("invalidateResponseBodiesForPathPrefixes edge cases", () => {
	test("drops every body when a prefix matches all paths and advances the epoch", () => {
		const before = responseBodyEpoch();
		const metadataKey = cacheKey("/v1/all-match/metadata");
		const profilesKey = cacheKey("/v1/all-match/profiles");
		setCachedResponseBody(metadataKey, entry());
		setCachedResponseBody(profilesKey, entry());

		invalidateResponseBodiesForPathPrefixes(["/v1/all-match"]);

		expect(responseBodyEpoch()).toBe(before + 1);
		expect(getCachedResponseBody(metadataKey)).toBeUndefined();
		expect(getCachedResponseBody(profilesKey)).toBeUndefined();
	});

	test("drops a body whose path is a longer numeric id starting with the prefix", () => {
		const before = responseBodyEpoch();
		const firstKey = cacheKey("/v1/collision/metadata/1");
		const tenthKey = cacheKey("/v1/collision/metadata/10");
		const secondKey = cacheKey("/v1/collision/metadata/2");
		const second = entry();
		setCachedResponseBody(firstKey, entry());
		setCachedResponseBody(tenthKey, entry());
		setCachedResponseBody(secondKey, second);

		invalidateResponseBodiesForPathPrefixes(["/v1/collision/metadata/1"]);

		expect(responseBodyEpoch()).toBe(before + 1);
		expect(getCachedResponseBody(firstKey)).toBeUndefined();
		expect(getCachedResponseBody(tenthKey)).toBeUndefined();
		expect(getCachedResponseBody(secondKey)).toEqual(second);
	});

	test("drops no body for a prefix containing the key separator", () => {
		const before = responseBodyEpoch();
		const metadataKey = cacheKey("/v1/separator/metadata");
		const stored = entry();
		setCachedResponseBody(metadataKey, stored);

		invalidateResponseBodiesForPathPrefixes(["/v1/separator/metadata\u0000c"]);

		expect(responseBodyEpoch()).toBe(before);
		expect(getCachedResponseBody(metadataKey)).toEqual(stored);
	});

	test("leaves the epoch alone on an empty cache", () => {
		const before = responseBodyEpoch();

		invalidateResponseBodiesForPathPrefixes(["/v1/metadata"]);

		expect(responseBodyEpoch()).toBe(before);
		expect(storedBodyCount()).toBe(0);
	});

	test("advances the epoch for an expired body matching the prefix", () => {
		const before = responseBodyEpoch();
		setCachedResponseBody(cacheKey("/v1/expired-match/metadata"), { ...entry(), expiresAt: Date.now() - 1 });

		invalidateResponseBodiesForPathPrefixes(["/v1/expired-match/metadata"]);

		expect(responseBodyEpoch()).toBe(before + 1);
		expect(storedBodyCount()).toBe(0);
	});

	test("is a no-op for an empty prefix list", () => {
		const before = responseBodyEpoch();
		const key = cacheKey("/v1/profiles");
		const stored = entry();
		setCachedResponseBody(key, stored);

		invalidateResponseBodiesForPathPrefixes([]);

		expect(responseBodyEpoch()).toBe(before);
		expect(getCachedResponseBody(key)).toEqual(stored);
	});
});

describe("invalidation properties", () => {
	const PATHS = [
		"/v1/metadata/movie-1",
		"/v1/metadata",
		"/v1/metadatax",
		"/v1/libraries/2",
		"/v1/metadata/filter-options",
		"/v1/collections",
		"/v1/me/continue-watching",
		"/v1/me/playback-progress",
		"/v1/admin/system",
		"/health",
	];
	const PROFILES = ["profile-a", "profile-b"];

	function cachedEntries(random: () => number): Array<{ key: string; path: string; profileId: string }> {
		return Array.from({ length: 1 + Math.floor(random() * 20) }, (_, index) => {
			const path = PATHS[Math.floor(random() * PATHS.length)] ?? PATHS[0] ?? "";
			const profileId = PROFILES[Math.floor(random() * PROFILES.length)] ?? "profile-a";
			const key = responseCacheKey({ pathWithQuery: path, cookie: "c", profileId, auth: "", apiKey: `key-${index}` });
			setCachedResponseBody(key, entry());

			return { key, path, profileId };
		});
	}

	test("a path-prefix flush drops exactly the matching bodies", () => {
		checkProperty(
			custom((random) => ({
				entries: cachedEntries(random),
				prefixes: Array.from(
					{ length: 1 + Math.floor(random() * 3) },
					() => CATALOG_LIST_PATH_PREFIXES[Math.floor(random() * CATALOG_LIST_PATH_PREFIXES.length)] ?? "/v1/metadata",
				),
			})),
			({ entries, prefixes }) => {
				invalidateResponseBodiesForPathPrefixes(prefixes);

				for (const { key, path } of entries) {
					const expectedMissing = prefixes.some((prefix) => path.startsWith(prefix));
					expect(getCachedResponseBody(key) === undefined).toBe(expectedMissing);
				}
			},
			{ runs: 200, seed: 0x50524546 },
		);
	});

	test("a profile flush drops exactly that profile's bodies", () => {
		checkProperty(
			custom((random) => ({ entries: cachedEntries(random), profileId: PROFILES[Math.floor(random() * PROFILES.length)] ?? "profile-a" })),
			({ entries, profileId }) => {
				invalidateProfileResponseBodies(profileId);

				for (const entry of entries) {
					const expectedMissing = entry.profileId === profileId;
					expect(getCachedResponseBody(entry.key) === undefined).toBe(expectedMissing);
				}
			},
			{ runs: 200, seed: 0x50524f46 },
		);
	});

	test("a progress flush drops only the profile's progress-bearing bodies", () => {
		const PROGRESS_PREFIXES = [
			"/v1/me/continue-watching",
			"/v1/me/playback-progress",
			"/v1/me/playback-suggestions",
			"/v1/playback-sessions/view/",
			"/v1/metadata/",
		];

		checkProperty(
			custom((random) => ({ entries: cachedEntries(random), profileId: PROFILES[Math.floor(random() * PROFILES.length)] ?? "profile-a" })),
			({ entries, profileId }) => {
				invalidateProgressResponseBodies(profileId);

				for (const entry of entries) {
					const expectedMissing = entry.profileId === profileId && PROGRESS_PREFIXES.some((prefix) => entry.path.startsWith(prefix));
					expect(getCachedResponseBody(entry.key) === undefined).toBe(expectedMissing);
				}
			},
			{ runs: 200, seed: 0x50524f47 },
		);
	});

	test("distinct identities never share a cache key", () => {
		const parts = ["", "a", "b", "/v1/x", "cookie", "profile"];
		checkProperty(
			custom((random) => {
				const tuple = () => Array.from({ length: 5 }, () => parts[Math.floor(random() * parts.length)] ?? "");
				const first = tuple();
				const second = [...first];
				const changed = Math.floor(random() * 5);
				second[changed] = `${second[changed]}-other`;

				return { first, second };
			}),
			({ first, second }) => {
				const build = (values: string[]) =>
					responseCacheKey({
						pathWithQuery: values[0] ?? "",
						cookie: values[1] ?? "",
						profileId: values[2] ?? "",
						auth: values[3] ?? "",
						apiKey: values[4] ?? "",
					});

				expect(build(first)).not.toBe(build(second));
			},
			{ runs: 500, seed: 0x4b455953 },
		);
	});
});

test("a progress flush drops cached bodies whose include asks for state or progress on any path", () => {
	const droppedPaths = [
		"/v1/episodes?seasonId=season-1&include=state",
		"/v1/episodes?include=images,state",
		"/v1/episodes?include=state%2Cimages",
		"/v1/seasons?include=progress",
		"/v1/seasons/season-1?include=episodes&include=progress",
		"/v1/discover/recommendations?include=state",
		"/v1/discover/popular?include=images,state",
		"/v1/metadata?include=state",
		"/v1/media-files?include=state",
		"/v1/metadata/meta-1?include=state",
	];
	const keptPaths = [
		"/v1/episodes?include=images",
		"/v1/episodes?include=stateful",
		"/v1/seasons?include=episodes",
		"/v1/discover/trending",
		"/v1/discover/recommendations?include=images",
		"/v1/metadata?page=2",
		"/v1/media-files?q=state",
		"/v1/search?q=progress",
	];
	for (const path of [...droppedPaths, ...keptPaths]) setCachedResponseBody(cacheKey(path), entry());
	setCachedResponseBody(cacheKey("/v1/metadata/meta-plain"), entry());
	const otherProfileKey = responseCacheKey({
		pathWithQuery: "/v1/episodes?include=state",
		cookie: "c",
		profileId: "other",
		auth: "",
		apiKey: "",
	});
	setCachedResponseBody(otherProfileKey, entry());

	invalidateProgressResponseBodies("p");

	for (const path of droppedPaths) expect(getCachedResponseBody(cacheKey(path))).toBeUndefined();
	for (const path of keptPaths) expect(getCachedResponseBody(cacheKey(path))).toBeDefined();
	// The broad metadata prefix drop stays in place for every cached metadata body.
	expect(getCachedResponseBody(cacheKey("/v1/metadata/meta-plain"))).toBeUndefined();
	expect(getCachedResponseBody(otherProfileKey)).toBeDefined();
});

test("invalidating one profile never drops another whose id starts with it", () => {
	const PROFILES = ["p", "p1", "p11", "p2"];

	checkProperty(
		custom((random) => ({
			entries: PROFILES.map((profileId, index) => ({
				profileId,
				key: responseCacheKey({ pathWithQuery: "/v1/cached", cookie: "", profileId, auth: "", apiKey: `key-${index}` }),
			})),
			target: PROFILES[Math.floor(random() * PROFILES.length)] ?? "p",
		})),
		({ entries, target }) => {
			invalidateResponseBodies();
			for (const item of entries) setCachedResponseBody(item.key, entry());

			invalidateProfileResponseBodies(target);

			for (const item of entries) expect(getCachedResponseBody(item.key) === undefined).toBe(item.profileId === target);
		},
		{ runs: 200, seed: 0x45544147 },
	);
});
