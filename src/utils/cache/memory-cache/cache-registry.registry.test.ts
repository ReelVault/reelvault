import { afterAll, describe, expect, test } from "bun:test";

import { MemoryCache } from "@/utils/cache/memory.cache";

import { cacheRegistrySnapshot, clearNamedCaches } from "./cache-registry.registry";

const cache = new MemoryCache<string>({ name: "test.registry-clear", ttlMs: -1, maxSize: -1 });

afterAll(() => {
	cache.destroy();
});

describe("clearNamedCaches", () => {
	test("empties a named cache and keeps it in the registry snapshot", () => {
		cache.set("key", "value");

		expect(cacheRegistrySnapshot().find((entry) => entry.name === "test.registry-clear")?.entries).toBe(1);

		clearNamedCaches();

		expect(cache.size).toBe(0);
		expect(cacheRegistrySnapshot().find((entry) => entry.name === "test.registry-clear")?.entries).toBe(0);
	});
});
