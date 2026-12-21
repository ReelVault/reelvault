import { expect, setSystemTime, test } from "bun:test";

import { PromiseTimeoutError } from "@/utils/async/promise.utils";

import { checkProperty, checkPropertyAsync, custom } from "../../../tests/helpers/property.helper";
import { MemoryCache } from "./memory.cache";

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void } {
	let resolve!: (value: T) => void;
	let reject!: (error: unknown) => void;
	const promise = new Promise<T>((_resolve, _reject) => {
		resolve = _resolve;
		reject = _reject;
	});

	return { promise, resolve, reject };
}

test("mget reads only present/fresh entries", () => {
	const cache = new MemoryCache<number>({ ttlMs: -1, maxSize: -1 });

	cache.set("a", 1);
	cache.set("b", 2);
	cache.set("c", 3);

	const result = cache.mget(["a", "b", "missing"]);
	expect(result.get("a")).toBe(1);
	expect(result.get("b")).toBe(2);
	expect(result.has("missing")).toBe(false);
	expect(result.size).toBe(2);
});

test("mget increments hits/misses per key like individual get() calls", () => {
	const cache = new MemoryCache<number>({ ttlMs: -1, maxSize: -1 });
	cache.set("a", 1);

	cache.mget(["a", "missing"]);
	const stats = cache.stats();
	expect(stats.hits).toBe(1);
	expect(stats.misses).toBe(1);
});

test("peek distinguishes a cached null hit from a miss", () => {
	const cache = new MemoryCache<string | null>({ ttlMs: -1, maxSize: -1 });
	cache.set("present", "value");
	cache.set("missing-profile", null);

	expect(cache.peek("present")).toBe("value");
	expect(cache.peek("missing-profile")).toBeNull();
	expect(cache.peek("absent")).toBeUndefined();
});

test("peek tallies hits and misses like get", () => {
	const cache = new MemoryCache<string | null>({ ttlMs: -1, maxSize: -1 });
	cache.set("present", "value");
	cache.set("missing-profile", null);

	cache.peek("present");
	cache.peek("missing-profile");
	cache.peek("absent");

	const stats = cache.stats();
	expect(stats.hits).toBe(2);
	expect(stats.misses).toBe(1);
});

test("peek reads an expired entry as a miss", () => {
	const cache = new MemoryCache<number>({ ttlMs: -1, maxSize: -1, expiresAt: (value) => value });
	cache.set("past", 1);
	cache.set("future", Number.MAX_SAFE_INTEGER);

	expect(cache.peek("past")).toBeUndefined();
	expect(cache.peek("future")).toBe(Number.MAX_SAFE_INTEGER);
});

test("peek stops answering a deleted entry", () => {
	const cache = new MemoryCache<string>({ ttlMs: -1, maxSize: -1 });
	cache.set("present", "value");
	expect(cache.peek("present")).toBe("value");

	cache.delete("present");

	expect(cache.peek("present")).toBeUndefined();
});

test("getOrSetMany returns cached values without invoking the loader for them", async () => {
	const cache = new MemoryCache<number>({ ttlMs: -1, maxSize: -1 });
	cache.set("a", 1);

	let requestedKeys: readonly string[] = [];
	const result = await cache.getOrSetMany(["a", "b"], (missing) => {
		requestedKeys = missing;

		return Promise.resolve(new Map([["b", 2]]));
	});

	expect(requestedKeys).toEqual(["b"]);
	expect(result.get("a")).toBe(1);
	expect(result.get("b")).toBe(2);
	expect(cache.get("b")).toBe(2); // now cached for next time
});

test("getOrSetMany caches only the keys the loader actually returns", async () => {
	const cache = new MemoryCache<number>({ ttlMs: -1, maxSize: -1 });

	const result = await cache.getOrSetMany(["a", "b"], async () => new Map([["a", 1]]));

	expect(result.get("a")).toBe(1);
	expect(result.has("b")).toBe(false);
	expect(cache.has("b")).toBe(false);
});

test("getOrSetMany accepts an entries array return value from the loader", async () => {
	const cache = new MemoryCache<number>({ ttlMs: -1, maxSize: -1 });

	const result = await cache.getOrSetMany(["a", "b"], async () => [
		["a", 1],
		["b", 2],
	]);

	expect(result.get("a")).toBe(1);
	expect(result.get("b")).toBe(2);
});

test("getOrSetMany rejects and caches nothing when the loader throws", async () => {
	const batchError = new Error("batch failed");
	const cache = new MemoryCache<number>({ ttlMs: -1, maxSize: -1 });

	await expect(
		cache.getOrSetMany(["a", "b"], () => {
			throw batchError;
		}),
	).rejects.toBe(batchError);

	expect(cache.has("a")).toBe(false);
	expect(cache.has("b")).toBe(false);
	expect(cache.stats().pendingLoads).toBe(0);
});

test("getOrSetMany dedupes against a concurrent single-key getOrSet for the same key", async () => {
	const cache = new MemoryCache<number>({ ttlMs: -1, maxSize: -1 });
	let batchLoaderCalls = 0;
	let singleLoaderCalls = 0;

	const batchPromise = cache.getOrSetMany(["shared"], async (missing) => {
		batchLoaderCalls++;
		await new Promise((resolve) => {
			setTimeout(resolve, 15);
		});

		return new Map(missing.map((key) => [key, 99]));
	});

	// Fired while the batch load is in flight — should ride along, not reload.
	const singlePromise = cache.getOrSet("shared", () => {
		singleLoaderCalls++;

		return Promise.resolve(1);
	});

	const [batchResult, singleResult] = await Promise.all([batchPromise, singlePromise]);

	expect(batchLoaderCalls).toBe(1);
	expect(singleLoaderCalls).toBe(0);
	expect(batchResult.get("shared")).toBe(99);
	expect(singleResult).toBe(99);
});

test("getOrSetMany leaves no pending load for a key the loader omits", async () => {
	const cache = new MemoryCache<number>({ ttlMs: -1, maxSize: -1 });

	// "b" is requested but never returned by the loader, and nothing separately
	// calls getOrSet("b") to consume its per-key pending promise. This should
	// resolve cleanly without an unhandled rejection warning.
	const result = await cache.getOrSetMany(["a", "b"], async () => new Map([["a", 1]]));
	expect(result.get("a")).toBe(1);

	// Give any stray unhandled rejection a chance to surface in this tick.
	await new Promise((resolve) => {
		setTimeout(resolve, 0);
	});
	expect(cache.stats().pendingLoads).toBe(0);
});

test("getOrRun coalesces concurrent calls for the same key into one loader run", async () => {
	const cache = new MemoryCache<string>({ ttlMs: -1, maxSize: -1 });
	let runs = 0;
	const gate = deferred<string>();
	const loader = () => {
		runs++;

		return gate.promise;
	};

	const first = cache.getOrRun("key-1", loader);
	const second = cache.getOrRun("key-1", loader);

	gate.resolve("value");
	expect(await first).toBe("value");
	expect(await second).toBe("value");
	expect(runs).toBe(1);
});

test("getOrRun runs the loader again once the previous run settled (no result caching)", async () => {
	const cache = new MemoryCache<number>({ ttlMs: -1, maxSize: -1 });
	let runs = 0;
	const loader = () => {
		runs++;

		return Promise.resolve(runs);
	};

	expect(await cache.getOrRun("key-1", loader)).toBe(1);
	expect(await cache.getOrRun("key-1", loader)).toBe(2);
	expect(runs).toBe(2);
	expect(cache.get("key-1")).toBeNull();
});

test("getOrRun keeps independent keys independent", async () => {
	const cache = new MemoryCache<string>({ ttlMs: -1, maxSize: -1 });

	expect(await Promise.all([cache.getOrRun("a", async () => "A"), cache.getOrRun("b", async () => "B")])).toEqual(["A", "B"]);
});

test("getOrRun propagates a failure to every waiter without poisoning the next run", async () => {
	const optimizeError = new Error("optimize failed");
	const cache = new MemoryCache<string>({ ttlMs: -1, maxSize: -1 });
	let runs = 0;
	const gate = deferred<string>();
	const loader = () => {
		runs++;

		return gate.promise;
	};

	const first = cache.getOrRun("key-1", loader);
	const second = cache.getOrRun("key-1", loader);
	first.catch(() => undefined);
	second.catch(() => undefined);
	gate.reject(optimizeError);

	await expect(first).rejects.toBe(optimizeError);
	await expect(second).rejects.toBe(optimizeError);
	expect(runs).toBe(1);
	expect(cache.stats().pendingLoads).toBe(0);

	expect(await cache.getOrRun("key-1", async () => "recovered")).toBe("recovered");
});

test("mget and getOrSetMany treat a cached null as a hit", async () => {
	const cache = new MemoryCache<string | null>({ ttlMs: -1, maxSize: -1 });
	cache.set("null-key", null);
	cache.set("value-key", "value");

	const batch = cache.mget(["null-key", "value-key", "missing"]);
	expect(batch.has("null-key")).toBe(true);
	expect(batch.get("null-key")).toBeNull();
	expect(batch.get("value-key")).toBe("value");
	expect(batch.has("missing")).toBe(false);

	let loaderCalls = 0;
	const loaded = await cache.getOrSetMany(["null-key", "missing"], (missing) => {
		loaderCalls++;
		expect(missing).toEqual(["missing"]);

		return Promise.resolve(new Map<string, string | null>([["missing", "loaded"]]));
	});
	expect(loaderCalls).toBe(1);
	expect(loaded.get("null-key")).toBeNull();
	expect(loaded.get("missing")).toBe("loaded");
});

test("a cached undefined is a hit for mget, getOrSet and get, with each read counted once", async () => {
	const cache = new MemoryCache<number | undefined>({ ttlMs: -1, maxSize: -1 });
	cache.set("undef", undefined);
	cache.set("num", 7);

	const batch = cache.mget(["undef", "num", "missing"]);
	expect(batch.has("undef")).toBe(true);
	expect(batch.get("undef")).toBeUndefined();
	expect(batch.get("num")).toBe(7);
	expect(batch.has("missing")).toBe(false);

	// The loader would return 99; a hit on the cached undefined returns undefined instead.
	expect(await cache.getOrSet("undef", () => Promise.resolve(99))).toBeUndefined();
	expect(cache.get("undef")).toBeUndefined();

	const stats = cache.stats();
	expect(stats.hits).toBe(4);
	expect(stats.misses).toBe(1);
});

test("a getOrSet hit makes the entry most recently used, so a later write evicts the other entry", async () => {
	const cache = new MemoryCache<number>({ ttlMs: -1, maxSize: 2 });
	cache.set("a", 1);
	cache.set("b", 2);

	expect(await cache.getOrSet("a", () => Promise.resolve(99))).toBe(1);
	expect(cache.keys()).toEqual(["b", "a"]);

	cache.set("c", 3);
	expect(cache.has("b")).toBe(false);
	expect(cache.get("a")).toBe(1);
	expect(cache.get("c")).toBe(3);
	expect(cache.stats().evictions).toBe(1);
});

test("maxWeight evicts least-recently-used entries until the total fits", () => {
	const cache = new MemoryCache<string>({ ttlMs: -1, maxSize: -1, maxWeight: 10, weigh: (value) => value.length });

	cache.set("a", "aaaa");
	cache.set("b", "bbbb");
	cache.set("c", "cccc"); // total 12 > 10 → evicts "a"

	expect(cache.has("a")).toBe(false);
	expect(cache.has("b")).toBe(true);
	expect(cache.has("c")).toBe(true);
	expect(cache.size).toBe(2);
});

test("maxWeight keeps recently read entries when evicting", () => {
	const cache = new MemoryCache<string>({ ttlMs: -1, maxSize: -1, maxWeight: 10, weigh: (value) => value.length });

	cache.set("a", "aaaa");
	cache.set("b", "bbbb");
	cache.get("a"); // "b" is now the least recently used
	cache.set("c", "cccc");

	expect(cache.has("a")).toBe(true);
	expect(cache.has("b")).toBe(false);
});

test("maxWeight never evicts the entry being written, even when it alone exceeds the budget", () => {
	const cache = new MemoryCache<string>({ ttlMs: -1, maxSize: -1, maxWeight: 4, weigh: (value) => value.length });

	cache.set("a", "aaaa");
	cache.set("big", "bbbbbbbbbb");

	expect(cache.has("a")).toBe(false);
	expect(cache.get("big")).toBe("bbbbbbbbbb");
});

test("overwriting a key replaces its weight instead of adding to it", () => {
	const cache = new MemoryCache<string>({ ttlMs: -1, maxSize: -1, maxWeight: 10, weigh: (value) => value.length });

	cache.set("a", "aaaa");
	cache.set("a", "aaaaaa"); // total 6, not 10
	cache.set("b", "bbbb"); // total 10 → fits without eviction

	expect(cache.has("a")).toBe(true);
	expect(cache.has("b")).toBe(true);
});

test("delete and clear release their weight", () => {
	const cache = new MemoryCache<string>({ ttlMs: -1, maxSize: -1, maxWeight: 10, weigh: (value) => value.length });

	cache.set("a", "aaaaaa");
	cache.set("b", "bbb"); // total 9
	cache.delete("a"); // total 3
	cache.set("c", "cccccc"); // total 9 → fits; a stale weight of 6 would evict "b"

	expect(cache.has("b")).toBe(true);
	expect(cache.has("c")).toBe(true);

	cache.clear();
	cache.set("e", "eeeee");
	cache.set("f", "fffff"); // exactly the budget once clear() reset the total

	expect(cache.has("e")).toBe(true);
	expect(cache.has("f")).toBe(true);
});

test("deleteWhere removes only the matching entries and returns their count", () => {
	const cache = new MemoryCache<number>({ ttlMs: -1, maxSize: -1 });
	cache.set("match-1", 1);
	cache.set("keep-1", 2);
	cache.set("match-2", 3);
	cache.set("keep-2", 4);

	expect(cache.deleteWhere((key) => key.startsWith("match-"))).toBe(2);
	expect(cache.keys()).toEqual(["keep-1", "keep-2"]);
	expect(cache.values()).toEqual([2, 4]);
	expect(cache.stats().evictions).toBe(0);
});

test("deleteWhere removes interleaved matches without skipping the entries after them", () => {
	const cache = new MemoryCache<number>({ ttlMs: -1, maxSize: -1 });
	cache.set("drop-0", 0);
	cache.set("keep-0", 1);
	cache.set("drop-1", 2);
	cache.set("keep-1", 3);
	cache.set("drop-2", 4);

	expect(cache.deleteWhere((key) => key.startsWith("drop-"))).toBe(3);
	expect(cache.keys()).toEqual(["keep-0", "keep-1"]);
	expect(cache.values()).toEqual([1, 3]);
});

test("deleteWhere returns zero and removes nothing when no key matches", () => {
	const cache = new MemoryCache<number>({ ttlMs: -1, maxSize: -1 });
	cache.set("a", 1);
	cache.set("b", 2);

	expect(cache.deleteWhere((key) => key.startsWith("match-"))).toBe(0);
	expect(cache.keys()).toEqual(["a", "b"]);
	expect(cache.values()).toEqual([1, 2]);
});

test("deleteWhere returns zero on an empty cache", () => {
	const cache = new MemoryCache<number>({ ttlMs: -1, maxSize: -1 });

	expect(cache.deleteWhere(() => true)).toBe(0);
	expect(cache.keys()).toEqual([]);
	expect(cache.size).toBe(0);
});

test("entries surviving a deleteWhere keep their order for the next max-size eviction", () => {
	const cache = new MemoryCache<number>({ ttlMs: -1, maxSize: 3 });
	cache.set("match-1", 1);
	cache.set("keep-1", 2);
	cache.set("keep-2", 3);

	expect(cache.deleteWhere((key) => key.startsWith("match-"))).toBe(1);
	cache.set("keep-3", 4);
	cache.set("keep-4", 5); // over the cap: evicts keep-1, the oldest survivor

	expect(cache.keys()).toEqual(["keep-2", "keep-3", "keep-4"]);
	expect(cache.values()).toEqual([3, 4, 5]);
});

test("deleteWhere releases the weight of the entries it removes", () => {
	const cache = new MemoryCache<string>({ ttlMs: -1, maxSize: -1, maxWeight: 10, weigh: (value) => value.length });
	cache.set("match-1", "aaaaaa");
	cache.set("keep-1", "bbb"); // total 9

	expect(cache.deleteWhere((key) => key.startsWith("match-"))).toBe(1);
	cache.set("keep-2", "cccccc"); // total 9 once the removed weight is released

	expect(cache.keys()).toEqual(["keep-1", "keep-2"]);
});

test("deleteWhere still removes every match when an eviction handler deletes another entry", () => {
	const evicted: string[] = [];
	const cache = new MemoryCache<number>({
		ttlMs: -1,
		maxSize: -1,
		onEvict: (key) => {
			evicted.push(key);
			if (key === "match-1") cache.delete("victim");
		},
	});
	cache.set("match-1", 1);
	cache.set("victim", 2);
	cache.set("match-2", 3);
	cache.set("keep-1", 4);

	expect(cache.deleteWhere((key) => key.startsWith("match-"))).toBe(2);
	expect(cache.keys()).toEqual(["keep-1"]);
	expect(cache.values()).toEqual([4]);
	expect(evicted).toEqual(["match-1", "victim", "match-2"]);
});

test("a load started before a no-match deleteWhere still caches its value", async () => {
	const cache = new MemoryCache<number>({ ttlMs: -1, maxSize: -1 });
	cache.set("present", 1);
	const gate = deferred<number>();
	const loaded = cache.getOrSet("loaded", () => gate.promise);

	expect(cache.deleteWhere((key) => key === "absent")).toBe(0);
	gate.resolve(7);

	expect(await loaded).toBe(7);
	expect(cache.get("loaded")).toBe(7);
});

test("a load started before a matching deleteWhere does not cache its value", async () => {
	const cache = new MemoryCache<number>({ ttlMs: -1, maxSize: -1 });
	cache.set("match-1", 1);
	const gate = deferred<number>();
	const loaded = cache.getOrSet("loaded", () => gate.promise);

	expect(cache.deleteWhere((key) => key.startsWith("match-"))).toBe(1);
	gate.resolve(7);

	expect(await loaded).toBe(7);
	expect(cache.get("loaded")).toBeNull();
	expect(cache.keys()).toEqual([]);
});

test("expired entries release their weight when they are read", async () => {
	const cache = new MemoryCache<string>({
		ttlMs: 50,
		sweepIntervalMs: 0,
		maxSize: -1,
		maxWeight: 10,
		weigh: (value) => value.length,
	});

	cache.set("a", "aaaaaa");
	await Bun.sleep(60);
	expect(cache.has("a")).toBe(false); // expired read removes "a" and its weight

	cache.set("b", "bbbbbb");
	cache.set("c", "cccc"); // total 10 → fits only if "a" no longer counts

	expect(cache.has("b")).toBe(true);
	expect(cache.has("c")).toBe(true);
});

test("each value expires at the instant it carries, not at a shared TTL", () => {
	const cache = new MemoryCache<number>({ ttlMs: -1, maxSize: -1, expiresAt: (value) => value });

	cache.set("past", 1);
	cache.set("future", Number.MAX_SAFE_INTEGER);

	expect(cache.get("past")).toBeNull();
	expect(cache.get("future")).toBe(Number.MAX_SAFE_INTEGER);
});

test("an entry with an infinite expiry answers get, peek and has at any later time", () => {
	try {
		setSystemTime(new Date(1000));
		const cache = new MemoryCache<number>({
			ttlMs: -1,
			maxSize: -1,
			sweepIntervalMs: 0,
			expiresAt: () => Number.POSITIVE_INFINITY,
		});
		cache.set("forever", 42);

		setSystemTime(new Date(9_999_999_999_999));
		expect(cache.get("forever")).toBe(42);
		expect(cache.peek("forever")).toBe(42);
		expect(cache.has("forever")).toBe(true);
	} finally {
		setSystemTime();
	}
});

test("an entry is fresh at its exact expiry instant and expired one millisecond later", () => {
	try {
		setSystemTime(new Date(1000));
		const seeded = (): MemoryCache<number> => {
			const cache = new MemoryCache<number>({ ttlMs: -1, maxSize: -1, sweepIntervalMs: 0, expiresAt: (value) => value });
			cache.set("k", 1000);

			return cache;
		};

		expect(seeded().get("k")).toBe(1000);
		expect(seeded().peek("k")).toBe(1000);
		expect(seeded().has("k")).toBe(true);

		setSystemTime(new Date(1001));
		expect(seeded().get("k")).toBeNull();
		expect(seeded().peek("k")).toBeUndefined();
		expect(seeded().has("k")).toBe(false);
	} finally {
		setSystemTime();
	}
});

test("setting a key again refreshes its TTL from the new write", () => {
	try {
		setSystemTime(new Date(1000));
		const cache = new MemoryCache<number>({ ttlMs: 100, maxSize: -1, sweepIntervalMs: 0 });
		cache.set("a", 1);

		setSystemTime(new Date(1090));
		cache.set("a", 2);

		setSystemTime(new Date(1180));
		expect(cache.get("a")).toBe(2);
		expect(cache.peek("a")).toBe(2);

		setSystemTime(new Date(1190));
		expect(cache.get("a")).toBe(2);

		setSystemTime(new Date(1191));
		expect(cache.has("a")).toBe(false);
		expect(cache.size).toBe(0);
	} finally {
		setSystemTime();
	}
});

test("a sweep at the exact expiry instant keeps the entry and drops it one millisecond later", () => {
	try {
		setSystemTime(new Date(1000));
		const evicted: string[] = [];
		const cache = new MemoryCache<number>({
			ttlMs: 100,
			maxSize: -1,
			sweepIntervalMs: 1,
			onEvict: (key, value) => {
				evicted.push(`${key}=${value}`);
			},
		});
		cache.set("a", 1);

		setSystemTime(new Date(1100));
		cache.set("b", 2);
		expect(cache.keys()).toEqual(["a", "b"]);
		expect(evicted).toEqual([]);

		setSystemTime(new Date(1101));
		cache.set("c", 3);
		expect(cache.keys()).toEqual(["b", "c"]);
		expect(evicted).toEqual(["a=1"]);
		expect(cache.stats().evictions).toBe(1);
	} finally {
		setSystemTime();
	}
});

test("a load that exceeds its deadline is evicted so the next caller can retry", async () => {
	let calls = 0;
	const cache = new MemoryCache<number>({ ttlMs: -1, maxSize: -1, loadTimeoutMs: 20 });

	await expect(
		cache.getOrSet("k", () => {
			calls++;

			return new Promise<number>(() => {
				// Never settles: the cache's own deadline is the behavior under test.
			});
		}),
	).rejects.toBeInstanceOf(PromiseTimeoutError);

	expect(cache.stats().pendingLoads).toBe(0);

	const value = await cache.getOrSet("k", () => {
		calls++;

		return Promise.resolve(7);
	});

	expect(value).toBe(7);
	expect(calls).toBe(2);
});

// ─── Model-based properties ──────────────────────────────────────────────────
// The unit tests above pin individual rules; these check that every rule still
// holds together after an arbitrary sequence of operations, against a plain
// reference implementation of the documented LRU + weight + TTL semantics.

type CacheOperation =
	| { kind: "set"; key: string; value: number }
	| { kind: "get"; key: string }
	| { kind: "has"; key: string }
	| { kind: "delete"; key: string }
	| { kind: "mget"; keys: string[] }
	| { kind: "clear" };

class ReferenceCache {
	readonly order: string[] = [];
	readonly values = new Map<string, number>();
	totalWeight = 0;
	evictions = 0;
	hits = 0;
	misses = 0;

	private readonly maxSize: number;
	private readonly maxWeight: number;

	constructor(maxSize: number, maxWeight: number) {
		this.maxSize = maxSize;
		this.maxWeight = maxWeight;
	}

	size(): number {
		return this.order.length;
	}

	entries(): Array<[string, number]> {
		return this.order.flatMap((key) => {
			const value = this.values.get(key);

			return value === undefined ? [] : [[key, value] as [string, number]];
		});
	}

	set(key: string, value: number): void {
		this.remove(key);
		if (this.maxSize !== -1 && this.order.length >= this.maxSize) this.evictOldest();
		this.values.set(key, value);
		this.order.push(key);
		this.totalWeight += value;

		while (this.maxWeight !== -1 && this.totalWeight > this.maxWeight) {
			const oldest = this.order[0];
			if (oldest === undefined || oldest === key) return;
			this.evictOldest();
		}
	}

	get(key: string): number | null {
		const value = this.values.get(key);
		if (value === undefined) {
			this.misses++;

			return null;
		}

		this.hits++;
		this.touch(key);

		return value;
	}

	has(key: string): boolean {
		return this.values.has(key);
	}

	delete(key: string): boolean {
		return this.remove(key);
	}

	mget(keys: readonly string[]): Map<string, number> {
		const result = new Map<string, number>();
		for (const key of keys) {
			const value = this.get(key);
			if (value !== null) result.set(key, value);
		}

		return result;
	}

	clear(): void {
		this.order.length = 0;
		this.values.clear();
		this.totalWeight = 0;
	}

	private touch(key: string): void {
		const index = this.order.indexOf(key);
		if (index === -1) return;
		this.order.splice(index, 1);
		this.order.push(key);
	}

	private remove(key: string): boolean {
		const value = this.values.get(key);
		if (value === undefined) return false;

		const index = this.order.indexOf(key);
		if (index !== -1) this.order.splice(index, 1);
		this.values.delete(key);
		this.totalWeight -= value;

		return true;
	}

	private evictOldest(): void {
		const key = this.order.shift();
		if (key === undefined) return;

		const value = this.values.get(key);
		if (value !== undefined) this.totalWeight -= value;
		this.values.delete(key);
		this.evictions++;
	}
}

function randomKey(random: () => number): string {
	return `k${Math.floor(random() * 5)}`;
}

test("matches the reference LRU + weight model over random operation sequences", () => {
	checkProperty(
		custom((random) => ({
			maxSize: random() < 0.2 ? -1 : 1 + Math.floor(random() * 4),
			maxWeight: random() < 0.2 ? -1 : Math.floor(random() * 20),
			operations: Array.from({ length: 1 + Math.floor(random() * 40) }, (): CacheOperation => {
				const pick = Math.floor(random() * 6);
				if (pick === 0) return { kind: "set", key: randomKey(random), value: Math.floor(random() * 11) };
				if (pick === 1) return { kind: "get", key: randomKey(random) };
				if (pick === 2) return { kind: "has", key: randomKey(random) };
				if (pick === 3) return { kind: "delete", key: randomKey(random) };
				if (pick === 4) return { kind: "mget", keys: Array.from({ length: Math.floor(random() * 4) }, () => randomKey(random)) };

				return { kind: "clear" };
			}),
		})),
		({ maxSize, maxWeight, operations }) => {
			const cache = new MemoryCache<number, string>({ ttlMs: -1, maxSize, maxWeight, weigh: (value) => value });
			const model = new ReferenceCache(maxSize, maxWeight);

			for (const operation of operations) {
				switch (operation.kind) {
					case "set":
						cache.set(operation.key, operation.value);
						model.set(operation.key, operation.value);
						break;
					case "get":
						expect(cache.get(operation.key)).toBe(model.get(operation.key));
						break;
					case "has":
						expect(cache.has(operation.key)).toBe(model.has(operation.key));
						break;
					case "delete":
						expect(cache.delete(operation.key)).toBe(model.delete(operation.key));
						break;
					case "mget":
						expect([...cache.mget(operation.keys)]).toEqual([...model.mget(operation.keys)]);
						break;
					case "clear":
						cache.clear();
						model.clear();
						break;
					default:
						throw new Error(`Unhandled operation: ${JSON.stringify(operation)}`);
				}

				expect(cache.keys()).toEqual(model.order);
				expect(cache.entries()).toEqual(model.entries());
				expect(cache.stats()).toMatchObject({
					entries: model.size(),
					hits: model.hits,
					misses: model.misses,
					evictions: model.evictions,
				});
			}
		},
		{ runs: 200, seed: 0x43414348 },
	);
});

type TimedOperation =
	| { kind: "set"; key: string; expiresIn: number }
	| { kind: "get"; key: string }
	| { kind: "has"; key: string }
	| { kind: "delete"; key: string }
	| { kind: "advance"; ms: number };

class ReferenceTimedCache {
	readonly order: string[] = [];
	readonly expiresAt = new Map<string, number>();
	evictions = 0;

	private readonly maxSize: number;

	constructor(maxSize: number) {
		this.maxSize = maxSize;
	}

	set(key: string, expiresAt: number, now: number): void {
		this.remove(key);
		if (this.maxSize !== -1 && this.order.length >= this.maxSize) this.evictOldest(now);
		this.expiresAt.set(key, expiresAt);
		this.order.push(key);
	}

	get(key: string, now: number): number | null {
		const expiresAt = this.expiresAt.get(key);
		if (expiresAt === undefined) return null;
		if (now > expiresAt) {
			this.remove(key);
			this.evictions++;

			return null;
		}

		const index = this.order.indexOf(key);
		this.order.splice(index, 1);
		this.order.push(key);

		return expiresAt;
	}

	has(key: string, now: number): boolean {
		const expiresAt = this.expiresAt.get(key);
		if (expiresAt === undefined) return false;
		if (now > expiresAt) {
			this.remove(key);
			this.evictions++;

			return false;
		}

		return true;
	}

	delete(key: string): boolean {
		return this.remove(key);
	}

	entries(): Array<[string, number]> {
		return this.order.flatMap((key) => {
			const expiresAt = this.expiresAt.get(key);

			return expiresAt === undefined ? [] : [[key, expiresAt] as [string, number]];
		});
	}

	private remove(key: string): boolean {
		if (!this.expiresAt.delete(key)) return false;

		const index = this.order.indexOf(key);
		if (index !== -1) this.order.splice(index, 1);

		return true;
	}

	private evictOldest(now: number): void {
		const key = this.order[0];
		if (key === undefined) return;

		const expiresAt = this.expiresAt.get(key);
		if (expiresAt !== undefined && now > expiresAt) {
			this.remove(key);
			this.evictions++;

			return;
		}

		this.remove(key);
		this.evictions++;
	}
}

test("matches the reference TTL model with an absolute per-value expiry", () => {
	let now = 1_000_000;

	try {
		checkProperty(
			custom((random) => ({
				maxSize: random() < 0.2 ? -1 : 1 + Math.floor(random() * 3),
				operations: Array.from({ length: 1 + Math.floor(random() * 40) }, (): TimedOperation => {
					const pick = Math.floor(random() * 5);
					if (pick === 0) return { kind: "set", key: randomKey(random), expiresIn: Math.floor(random() * 60) - 10 };
					if (pick === 1) return { kind: "get", key: randomKey(random) };
					if (pick === 2) return { kind: "has", key: randomKey(random) };
					if (pick === 3) return { kind: "delete", key: randomKey(random) };

					return { kind: "advance", ms: Math.floor(random() * 25) };
				}),
			})),
			({ maxSize, operations }) => {
				now = 1_000_000;
				setSystemTime(new Date(now));

				const cache = new MemoryCache<number, string>({
					ttlMs: -1,
					maxSize,
					sweepIntervalMs: 0,
					expiresAt: (value) => value,
				});
				const model = new ReferenceTimedCache(maxSize);

				for (const operation of operations) {
					switch (operation.kind) {
						case "set": {
							const expiresAt = now + operation.expiresIn;
							cache.set(operation.key, expiresAt);
							model.set(operation.key, expiresAt, now);
							break;
						}
						case "get":
							expect(cache.get(operation.key)).toBe(model.get(operation.key, now));
							break;
						case "has":
							expect(cache.has(operation.key)).toBe(model.has(operation.key, now));
							break;
						case "delete":
							expect(cache.delete(operation.key)).toBe(model.delete(operation.key));
							break;
						case "advance":
							now += operation.ms;
							setSystemTime(new Date(now));
							break;
						default:
							throw new Error(`Unhandled operation: ${JSON.stringify(operation)}`);
					}

					expect(cache.keys()).toEqual(model.order);
					expect(cache.entries()).toEqual(model.entries());
					expect(cache.stats().evictions).toBe(model.evictions);
				}
			},
			{ runs: 200, seed: 0x54544c50 },
		);
	} finally {
		setSystemTime();
	}
});

test("a cached null is a hit for get, mget, getOrSet and batch loads", async () => {
	const KEYS = ["k0", "k1", "k2", "k3", "k4"];
	const VALUES: Array<number | null> = [null, 0, 1, -1];

	await checkPropertyAsync(
		custom((random) => ({
			entries: KEYS.filter(() => random() < 0.6).map((key) => [key, VALUES[Math.floor(random() * VALUES.length)] ?? null] as const),
			query: KEYS.filter(() => random() < 0.6),
		})),
		async ({ entries, query }) => {
			const stored = new Map(entries);
			const seed = (): MemoryCache<number | null> => {
				const cache = new MemoryCache<number | null>({ ttlMs: -1, maxSize: -1 });
				for (const [key, value] of stored) cache.set(key, value);

				return cache;
			};

			const cache = seed();
			const result = cache.mget(query);
			expect([...result.keys()]).toEqual(query.filter((key) => stored.has(key)));
			for (const [key, value] of result) expect(value).toBe(stored.get(key) ?? null);

			const loaded: string[] = [];
			for (const key of query) {
				const value = await cache.getOrSet(key, () => {
					loaded.push(key);

					return Promise.resolve(99);
				});
				expect(value).toBe(stored.has(key) ? (stored.get(key) ?? null) : 99);
			}
			expect(loaded).toEqual(query.filter((key) => !stored.has(key)));

			const batchCache = seed();
			let batchMissing: readonly string[] = [];
			const batch = await batchCache.getOrSetMany(query, (missing) => {
				batchMissing = missing;

				return Promise.resolve(new Map(missing.map((key) => [key, 10] as const)));
			});
			expect(batchMissing).toEqual(query.filter((key) => !stored.has(key)));
			for (const key of query) expect(batch.get(key)).toBe(stored.has(key) ? (stored.get(key) ?? null) : 10);
		},
		{ runs: 100, seed: 0x4e554c4c },
	);
});
