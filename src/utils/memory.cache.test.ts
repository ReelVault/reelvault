import { expect, test } from "bun:test";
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
