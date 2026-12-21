import { afterAll, describe, expect, test } from "bun:test";

import { MemoryCache } from "@/utils/cache/memory.cache";

import { useTestDatabase } from "./test-database.helper";

useTestDatabase();

const namedCache = new MemoryCache<string>({ name: "test.helper-named-cache", ttlMs: -1, maxSize: -1 });

afterAll(() => {
	namedCache.destroy();
});

describe("useTestDatabase named-cache isolation", () => {
	test("seeds a named cache entry in one test", () => {
		namedCache.set("seeded", "from-first-test");

		expect(namedCache.get("seeded")).toBe("from-first-test");
	});

	test("does not carry the named cache entry into the next test", () => {
		expect(namedCache.get("seeded")).toBeNull();
		expect(namedCache.size).toBe(0);
	});
});
