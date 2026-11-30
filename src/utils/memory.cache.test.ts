import { describe, expect, test } from "bun:test";
import { MemoryCache } from "./memory.cache";

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
	let resolveDeferred!: (value: T) => void;
	const promise = new Promise<T>((resolve) => {
		resolveDeferred = resolve;
	});

	return { promise, resolve: resolveDeferred };
}

test("a load started before clear cannot cache its stale value", async () => {
	const cache = new MemoryCache<string>();
	const oldLoad = deferred<string>();
	let calls = 0;
	const stale = cache.getOrSet("token", () => {
		calls++;

		return oldLoad.promise;
	});

	cache.clear();
	const fresh = cache.getOrSet("token", () => {
		calls++;

		return Promise.resolve("fresh");
	});
	expect(calls).toBe(2);

	oldLoad.resolve("stale");
	expect(await stale).toBe("stale");
	expect(await fresh).toBe("fresh");
	expect(cache.get("token")).toBe("fresh");
	expect(await cache.getOrSet("token", () => Promise.resolve("third"))).toBe("fresh");
	expect(calls).toBe(2);
});

test("a batch load started before clear cannot cache its stale values", async () => {
	const cache = new MemoryCache<string>();
	const oldLoad = deferred<Map<string, string>>();
	const stale = cache.getOrSetMany(["token"], () => oldLoad.promise);
	cache.clear();
	const fresh = cache.getOrSet("token", () => Promise.resolve("fresh"));

	oldLoad.resolve(new Map([["token", "stale"]]));
	expect((await stale).get("token")).toBe("stale");
	expect(await fresh).toBe("fresh");
	expect(cache.get("token")).toBe("fresh");
});

function seededRandom(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let value = Math.imul(state ^ (state >>> 15), 1 | state);
		value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);

		return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
	};
}

describe("set coherence with in-flight reads", () => {
	test("a completed set replaces the pre-write value", () => {
		const cache = new MemoryCache<string>({ ttlMs: -1, maxSize: -1 });

		cache.set("token", "v0");
		cache.set("token", "v1");

		expect(cache.get("token")).toBe("v1");
	});

	test("a single in-flight read on token cannot overwrite a set value", async () => {
		const cache = new MemoryCache<string>({ ttlMs: -1, maxSize: -1 });
		const oldLoad = deferred<string>();
		const stale = cache.getOrSet("token", () => oldLoad.promise);

		cache.set("token", "v1");
		oldLoad.resolve("v0");

		expect(await stale).toBe("v0");
		expect(cache.get("token")).toBe("v1");
	});

	test("a read in flight across a set cannot re-store the old value", async () => {
		const random = seededRandom(0x43414348);

		for (let caseIndex = 0; caseIndex < 100; caseIndex++) {
			const cache = new MemoryCache<string>({ ttlMs: -1, maxSize: -1 });
			const key = `k-${String(caseIndex).padStart(3, "0")}-${Math.floor(random() * 1000)}`;
			const oldLoad = deferred<string>();
			const stale = cache.getOrSet(key, () => oldLoad.promise);

			cache.set(key, "v1");
			expect(cache.get(key)).toBe("v1");

			oldLoad.resolve("v0");
			expect(await stale).toBe("v0");
			expect(cache.get(key)).toBe("v1");
		}
	});
});
