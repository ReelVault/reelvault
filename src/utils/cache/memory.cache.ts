import { env } from "@/config/env.config";
import { MINUTE } from "@/config/server/server.constants";
import { detach, withTimeout } from "@/utils/async/promise.utils";
import { type MemoryCacheStats, registerNamedCache, unregisterNamedCache } from "@/utils/cache/memory-cache/cache-registry.registry";
import { DomainError } from "@/utils/errors/domain.errors";
import { roundTo } from "@/utils/math/math.utils";

// Benchmark honesty escape hatches (see env.config): with caches disabled every
// cache reports a miss and drops writes; with dedup disabled concurrent loads
// are not coalesced. Both default off; `bun run benchmark` sets them.
const storageDisabled = env.REELVAULT_BENCH_DISABLE_CACHES === "true";
const dedupDisabled = env.REELVAULT_BENCH_DISABLE_DEDUP === "true";

interface MemoryCacheOptions<T, K extends string> {
	/**
	 * Entry time-to-live in ms. Set to '-1' to disable expiration.
	 * @default 5 * 60 * 1000 // 5 minutes
	 */
	ttlMs?: number | undefined;
	/**
	 * Maximum number of entries (LRU eviction). Set to '-1' to disable the limit.
	 * @default 500
	 */
	maxSize?: number | undefined;
	/**
	 * Total weight budget (LRU eviction by weight, e.g. bytes). Each entry is weighed once,
	 * at insert, by `weigh`; without `weigh` every entry weighs 0. Set to '-1' to disable.
	 * @default -1
	 */
	maxWeight?: number | undefined;
	/** Weight of one value, consulted on insert. Only meaningful together with `maxWeight`. */
	weigh?: ((value: T) => number) | undefined;
	/**
	 * Absolute expiry (epoch ms) of one value, read on insert. When set it replaces
	 * `ttlMs` for every entry, so each value can carry its own lifetime.
	 */
	expiresAt?: ((value: T) => number) | undefined;
	/**
	 * How often (ms) to sweep for expired entries in the background.
	 * Only active when entries can expire (a ttlMs other than -1, or `expiresAt`). Set to 0 to disable.
	 * @default ttlMs (sweep once per TTL period)
	 */
	sweepIntervalMs?: number | undefined;
	/**
	 * Unique name to register this instance under the admin cache-stats registry.
	 * Instances without a name are not reported by cacheRegistrySnapshot().
	 */
	name?: string | undefined;
	/**
	 * Called synchronously whenever an entry leaves the cache (LRU eviction,
	 * TTL expiry via sweep/get, explicit delete/clear). Useful for releasing
	 * resources tied to a value (file handles, readable streams, timers).
	 * Errors thrown here are caught and ignored so cache internals stay consistent.
	 */
	onEvict?: ((key: K, value: T) => void) | undefined;
	/**
	 * Hard deadline for one `getOrSet`/`getOrRun` loader. A timed-out load
	 * rejects and leaves `pending`, so later callers retry instead of joining a
	 * promise that may never settle. Off by default: most loaders are local DB
	 * reads, and only external/plugin calls need this guard.
	 */
	loadTimeoutMs?: number | undefined;
}

interface CacheEntry<T, K extends string> {
	key: K;
	value: T;
	expiresAt: number; // Number.POSITIVE_INFINITY when TTL is disabled
	weight: number;
	// Intrusive LRU list: head is the oldest entry, tail the most recently used.
	// Touching a hit relinks four pointers instead of the two Map hashes a
	// delete+set costs (measured ~2x faster on the hit path).
	previous: CacheEntry<T, K> | null;
	next: CacheEntry<T, K> | null;
}

type EvictReason = "lru" | "ttl" | "delete" | "clear";

export class MemoryCache<T, K extends string = string> {
	private readonly cache = new Map<K, CacheEntry<T, K>>();
	private head: CacheEntry<T, K> | null = null;
	private tail: CacheEntry<T, K> | null = null;
	private readonly ttlMs: number;
	private readonly expiresAtOf: ((value: T) => number) | undefined;
	/** True when entries can expire: a TTL is set, or each value carries its own `expiresAt`. */
	private readonly expires: boolean;
	private readonly maxSize: number;
	private readonly maxWeight: number;
	private readonly weigh: ((value: T) => number) | undefined;
	private readonly loadTimeoutMs: number | undefined;
	private totalWeight = 0;
	private readonly onEvict: ((key: K, value: T) => void) | undefined;
	private readonly registryName: string | undefined;
	private readonly registryEntry: (() => Omit<MemoryCacheStats, "name">) | undefined;
	private hits = 0;
	private misses = 0;
	private evictions = 0;
	/** Sweep period in ms, 0 when sweeping is off. Sweeps run from writes, so no timer outlives the cache. */
	private readonly sweepMs: number;
	private lastSweepAt = 0;

	// Deduplicates concurrent getOrSet() calls for the same key so the loader
	// runs once, not once-per-caller. Critical under parallel range-requests
	// (e.g. video seek firing several overlapping fetches for the same metadata).
	private readonly pending = new Map<K, Promise<T>>();
	/** Bumped by every value mutation so a load started before it cannot write a stale value back. */
	private generation = 0;

	constructor(options: MemoryCacheOptions<T, K> = {}) {
		this.ttlMs = options.ttlMs ?? 5 * MINUTE;
		this.expiresAtOf = options.expiresAt;
		this.expires = this.expiresAtOf !== undefined || this.ttlMs !== -1;
		this.maxSize = options.maxSize ?? 500;
		this.maxWeight = options.maxWeight ?? -1;
		this.weigh = options.weigh;
		this.loadTimeoutMs = options.loadTimeoutMs;
		this.onEvict = options.onEvict;
		this.registryName = options.name;
		this.registryEntry = options.name ? () => this.stats() : undefined;
		if (this.registryName && this.registryEntry) registerNamedCache(this.registryName, this.registryEntry, () => this.clear());

		// Sweeps drop TTL-expired entries that are never read again, so they don't leak memory.
		this.sweepMs = options.sweepIntervalMs ?? (this.ttlMs === -1 ? 0 : this.ttlMs);
	}

	get size(): number {
		return this.cache.size;
	}

	has(key: K): boolean {
		if (storageDisabled) return false;

		const entry = this.cache.get(key);
		if (!entry) return false;

		return !this.dropIfExpired(key, entry);
	}

	get(key: K): T | null {
		const entry = this.lookup(key);

		return entry ? entry.value : null;
	}

	/**
	 * Presence-aware peek for warm-hit fast paths: the stored value on a fresh
	 * hit (a cached `null` included, unlike `get()`), `undefined` on a miss or
	 * expiry. Callers that store `undefined` cannot tell it from a miss here and
	 * must fall back to `getOrSet`, which still returns it correctly. Tallies
	 * hit/miss and touches LRU order exactly like `get()`; a miss followed by
	 * `getOrSet` therefore tallies the miss twice, as the segment-guard `get()`
	 * fast path already does.
	 */
	peek(key: K): T | undefined {
		return this.lookup(key)?.value;
	}

	/**
	 * Presence-aware lookup: returns the stored entry itself on a fresh hit,
	 * `undefined` on a miss or expiry. `get()` cannot distinguish a miss from
	 * a cached `null`, which broke negative caching (a cached "not found" was
	 * re-queried), so presence-aware callers read the entry directly instead
	 * of allocating a `{ hit, value }` result per call.
	 */
	private lookup(key: K): CacheEntry<T, K> | undefined {
		if (storageDisabled) {
			this.misses++;

			return undefined;
		}

		const entry = this.cache.get(key);
		if (!entry) {
			this.misses++;

			return undefined;
		}

		if (this.dropIfExpired(key, entry)) {
			this.misses++;

			return undefined;
		}

		this.hits++;

		// LRU touch: relink the entry at the tail. The weight budget evicts the
		// oldest entry too, so the order matters even without an entry-count limit.
		this.touch(entry);

		return entry;
	}

	set(key: K, value: T): void {
		this.store(key, value);
		this.generation++;
	}

	/** Writes a value without invalidating other loads; only explicit mutations bump `generation`. */
	private store(key: K, value: T): void {
		if (storageDisabled) return;

		const now = Date.now();
		this.sweepIfDue(now);
		this.remove(key); // reset position if the key already existed; overwriting isn't an eviction

		if (this.maxSize !== -1 && this.cache.size >= this.maxSize) {
			this.evictOldest();
		}

		const weight = this.weigh?.(value) ?? 0;
		this.append({ key, value, expiresAt: this.expiryOf(value, now), weight, previous: null, next: null });
		this.totalWeight += weight;
		this.evictOverWeight(key);
	}

	/**
	 * Returns the cached value if present and fresh; otherwise calls `loader`,
	 * caches the result, and returns it. Concurrent calls for the same key while
	 * a load is in flight share the same promise instead of triggering duplicate
	 * loads — important when many parallel requests (e.g. video byte-range
	 * fetches) miss the cache for the same key at once.
	 *
	 * Note on stats: each concurrent caller that misses still increments
	 * `misses` individually (via the internal `get()` call), even though only
	 * one of them actually triggers `loader`. `misses` reflects cache lookups,
	 * not loader invocations.
	 *
	 * If `loader` rejects, nothing is cached and the rejection propagates to all
	 * callers awaiting that key.
	 */
	getOrSet(key: K, loader: () => Promise<T>): Promise<T> {
		const entry = this.lookup(key);
		if (entry) return Promise.resolve(entry.value);

		const inFlight = this.pending.get(key);
		if (inFlight) return inFlight;

		const generation = this.generation;

		return this.trackLoad(key, async () => {
			const value = await loader();
			if (generation === this.generation) this.store(key, value);

			return value;
		});
	}

	/**
	 * Deduplicates concurrent calls for the same key while `loader` runs, without
	 * caching the result: once the loader settles, the next call runs it again.
	 * A concurrent `getOrSet`/`getOrRun` for the same key shares the in-flight
	 * promise; in-flight loads count toward `pendingLoads` in stats().
	 */
	getOrRun(key: K, loader: () => Promise<T>): Promise<T> {
		const inFlight = this.pending.get(key);
		if (inFlight) return inFlight;

		return this.trackLoad(key, loader);
	}

	/**
	 * The in-flight promise for `key`, or undefined — lets a caller await the
	 * settlement of a running load without starting one.
	 */
	peekPending(key: K): Promise<T> | undefined {
		return this.pending.get(key);
	}

	/**
	 * Reads multiple keys at once. Missing/expired keys are simply absent from
	 * the returned Map (not set to null), so `result.has(key)` tells you what
	 * was found. Uses `lookup` (not `get`) so a cached `null`/`undefined` value
	 * is returned instead of being mistaken for a miss. Each lookup updates LRU
	 * order and hit/miss stats exactly as individual `get()` calls would.
	 */
	mget(keys: readonly K[]): Map<K, T> {
		const result = new Map<K, T>();
		for (const key of keys) {
			const entry = this.lookup(key);
			if (entry) result.set(key, entry.value);
		}

		return result;
	}

	/**
	 * Batch counterpart to `getOrSet`: resolves already-cached keys immediately
	 * and calls `loader` once with only the missing/expired keys, then caches
	 * and returns every requested key. Concurrent calls sharing a missing key
	 * with an in-flight `getOrSet`/`getOrSetMany` call for that key reuse the
	 * same pending promise instead of loading it twice.
	 *
	 * `loader` receives the list of missing keys and must return a Map (or
	 * entries array) covering all of them — any key it omits is left out of
	 * the result and NOT cached, so a subsequent call will try loading it again.
	 *
	 * If `loader` rejects, nothing new is cached and the rejection propagates
	 * to the caller; already-cached keys resolved before the call are not lost
	 * (they were never awaiting the loader in the first place).
	 */
	async getOrSetMany(
		keys: readonly K[],
		loader: (missingKeys: readonly K[]) => Promise<Map<K, T> | ReadonlyArray<readonly [K, T]>>,
	): Promise<Map<K, T>> {
		const result = this.mget(keys);
		const missing = keys.filter((key) => !result.has(key));
		if (missing.length === 0) return result;

		// Reuse in-flight single-key loads where possible; only ask the batch
		// loader for keys that are neither cached nor already being loaded.
		const awaitingPending: Array<[K, Promise<T>]> = [];
		const toLoad: K[] = [];
		for (const key of missing) {
			const inFlight = this.pending.get(key);
			if (inFlight) awaitingPending.push([key, inFlight]);
			else toLoad.push(key);
		}

		const [pendingResults, loaderResult] = await Promise.all([
			Promise.all(awaitingPending.map(async ([key, promise]) => [key, await promise] as const)),
			toLoad.length > 0 ? this.runBatchLoader(toLoad, loader) : Promise.resolve(new Map<K, T>()),
		]);

		for (const [key, value] of pendingResults) result.set(key, value);

		for (const [key, value] of loaderResult) result.set(key, value);

		return result;
	}

	/** Shares one in-flight load per key; the key leaves `pending` once the load settles. */
	private trackLoad(key: K, load: () => Promise<T>): Promise<T> {
		if (dedupDisabled) return load();

		const loadTimeoutMs = this.loadTimeoutMs;
		let boundedLoad = load;
		if (loadTimeoutMs !== undefined) {
			boundedLoad = async () => await withTimeout(load(), loadTimeoutMs, `cache ${this.registryName ?? "unnamed"} load ${key}`);
		}

		const pendingSlot: { promise?: Promise<T> } = {};
		const promise = (async () => {
			try {
				return await boundedLoad();
			} finally {
				// A load started after clear() owns its pending slot; an older load
				// finishing later must not delete that newer entry.
				if (this.pending.get(key) === pendingSlot.promise) this.pending.delete(key);
			}
		})();
		pendingSlot.promise = promise;
		this.pending.set(key, promise);

		return promise;
	}

	delete(key: K): boolean {
		const entry = this.remove(key);
		this.generation++;
		if (entry) this.notifyEvict(key, entry.value, "delete");

		return entry !== undefined;
	}

	/**
	 * Deletes every entry whose key satisfies `predicate` and returns how many were removed.
	 * Walks the LRU list directly instead of materializing `keys()`, so a flush that matches
	 * few entries (or none) allocates only for the matches. Matches are collected before any
	 * removal, as in `sweep`, because `onEvict` may touch the cache while being notified;
	 * the predicate itself must not mutate the cache. Removals notify as "delete", like
	 * `delete()`, and `generation` bumps once when anything was removed so a load started
	 * before the flush cannot write a stale value back.
	 */
	deleteWhere(predicate: (key: K) => boolean): number {
		const matched: Array<CacheEntry<T, K>> = [];
		for (let entry = this.head; entry; entry = entry.next) {
			if (predicate(entry.key)) matched.push(entry);
		}
		if (matched.length === 0) return 0;

		let deleted = 0;
		for (const entry of matched) {
			const removed = this.remove(entry.key);
			if (removed) {
				deleted++;
				this.notifyEvict(removed.key, removed.value, "delete");
			}
		}
		if (deleted > 0) this.generation++;

		return deleted;
	}

	clear(): void {
		if (this.onEvict) {
			for (const [key, entry] of this.cache) this.notifyEvict(key, entry.value, "clear");
		}

		this.cache.clear();
		this.head = null;
		this.tail = null;
		this.pending.clear();
		this.generation++;
		this.totalWeight = 0;
	}

	destroy(): void {
		this.clear();

		// Drop the admin-stats registration so dynamically named caches do not leak closures.
		if (this.registryName) unregisterNamedCache(this.registryName, this.registryEntry);
	}

	keys(): K[] {
		const keys: K[] = [];
		for (let entry = this.head; entry; entry = entry.next) keys.push(entry.key);

		return keys;
	}

	values(): T[] {
		const values: T[] = [];
		for (let entry = this.head; entry; entry = entry.next) values.push(entry.value);

		return values;
	}

	entries(): Array<[K, T]> {
		const entries: Array<[K, T]> = [];
		for (let entry = this.head; entry; entry = entry.next) entries.push([entry.key, entry.value]);

		return entries;
	}

	stats(): Omit<MemoryCacheStats, "name"> {
		const total = this.hits + this.misses;

		return {
			entries: this.cache.size,
			maxSize: this.maxSize === -1 ? null : this.maxSize,
			hits: this.hits,
			misses: this.misses,
			hitRate: total === 0 ? null : roundTo(this.hits / total, 3),
			evictions: this.evictions,
			pendingLoads: this.pending.size,
		};
	}

	/** Deletes an entry and releases its weight. Returns the removed entry, if any. */
	private remove(key: K): CacheEntry<T, K> | undefined {
		const entry = this.cache.get(key);
		if (!entry) return undefined;

		this.unlink(entry);
		this.cache.delete(key);
		this.totalWeight -= entry.weight;

		return entry;
	}

	private append(entry: CacheEntry<T, K>): void {
		entry.previous = this.tail;
		entry.next = null;
		if (this.tail) this.tail.next = entry;
		else this.head = entry;
		this.tail = entry;
		this.cache.set(entry.key, entry);
	}

	private touch(entry: CacheEntry<T, K>): void {
		if (entry === this.tail) return;

		this.unlink(entry);
		this.append(entry);
	}

	private unlink(entry: CacheEntry<T, K>): void {
		if (entry.previous) entry.previous.next = entry.next;
		else this.head = entry.next;
		if (entry.next) entry.next.previous = entry.previous;
		else this.tail = entry.previous;
		entry.previous = null;
		entry.next = null;
	}

	private expiryOf(value: T, now: number): number {
		if (this.expiresAtOf) return this.expiresAtOf(value);

		return this.ttlMs === -1 ? Number.POSITIVE_INFINITY : now + this.ttlMs;
	}

	private evictOldest(): void {
		// Prefer evicting an already-expired entry over a live one. Only the
		// oldest-inserted entry (the list head) is checked here — a full scan
		// would defeat the O(1) eviction cost; the periodic sweep handles the rest.
		const oldest = this.head;
		if (!oldest) return;

		if (this.expires && this.isExpired(oldest)) {
			this.remove(oldest.key);
			this.notifyEvict(oldest.key, oldest.value, "ttl");

			return;
		}

		const oldestEntry = this.remove(oldest.key);
		if (oldestEntry) this.notifyEvict(oldestEntry.key, oldestEntry.value, "lru");
	}

	/**
	 * Evicts least-recently-used entries until the weight budget holds. The entry
	 * just written (`keep`) is never evicted here, so one oversized value stays
	 * cached alone instead of being dropped on insert.
	 */
	private evictOverWeight(keep: K): void {
		while (this.maxWeight !== -1 && this.totalWeight > this.maxWeight) {
			const oldestKey = this.head?.key;
			if (oldestKey === undefined || oldestKey === keep) return;

			this.evictOldest();
		}
	}

	private sweepIfDue(now: number): void {
		if (this.sweepMs <= 0 || now - this.lastSweepAt < this.sweepMs) return;

		this.lastSweepAt = now;
		this.sweep(now);
	}

	private sweep(now: number): void {
		const expired: Array<CacheEntry<T, K>> = [];
		for (let entry = this.head; entry; entry = entry.next) {
			if (this.isExpired(entry, now)) expired.push(entry);
		}

		// Collect first: onEvict may touch the cache, and iterating a list it
		// mutates would visit stale nodes.
		for (const entry of expired) {
			const removed = this.remove(entry.key);
			if (removed) this.notifyEvict(removed.key, removed.value, "ttl");
		}
	}

	/** Removes an entry whose TTL ran out, reporting it as evicted. Returns whether it was dropped. */
	private dropIfExpired(key: K, entry: CacheEntry<T, K>): boolean {
		if (!(this.expires && this.isExpired(entry))) return false;

		this.remove(key);
		this.notifyEvict(key, entry.value, "ttl");

		return true;
	}

	private isExpired(entry: CacheEntry<T, K>, now?: number): boolean {
		if (entry.expiresAt === Number.POSITIVE_INFINITY) return false;

		return (now ?? Date.now()) > entry.expiresAt;
	}

	// Runs the batch loader for `keys`, registering a per-key pending promise
	// for each one (resolved/rejected together with the batch) so a concurrent
	// single-key getOrSet() for the same key dedupes against this call instead
	// of triggering its own load.
	private async runBatchLoader(
		keys: readonly K[],
		loader: (missingKeys: readonly K[]) => Promise<Map<K, T> | ReadonlyArray<readonly [K, T]>>,
	): Promise<Map<K, T>> {
		const settled = new Map<K, T>();
		const generation = this.generation;
		const batchPromise: Promise<Map<K, T>> = (async () => {
			const loaded = await loader(keys);
			const loadedMap = loaded instanceof Map ? loaded : new Map(loaded);
			for (const key of keys) {
				const value = loadedMap.get(key);
				if (value === undefined) continue;

				if (generation === this.generation) this.store(key, value);
				settled.set(key, value);
			}

			return settled;
		})();

		if (!dedupDisabled) {
			for (const key of keys) {
				const perKeyPromise = (async () => {
					const loadedMap = await batchPromise;
					const value = loadedMap.get(key);
					if (value === undefined)
						throw new DomainError("internal", `getOrSetMany: loader did not return a value for key "${key}"`, {
							code: "memory_cache.loader_value_missing",
						});

					return value;
				})();
				// Nobody may ever await this specific per-key promise (e.g. no concurrent
				// getOrSet() call arrives for this key), which would otherwise surface as
				// an unhandled rejection when the key is missing from the loader result.
				// allSettled observes the rejection without altering it for other awaiters.
				detach(Promise.allSettled([perKeyPromise]));
				this.pending.set(key, perKeyPromise);
			}
		}

		try {
			return await batchPromise;
		} finally {
			for (const key of keys) this.pending.delete(key);
		}
	}

	private notifyEvict(key: K, value: T, reason: EvictReason): void {
		if (reason === "lru" || reason === "ttl") this.evictions++;

		if (!this.onEvict) return;

		try {
			this.onEvict(key, value);
		} catch {
			// onEvict must never break cache invariants
		}
	}
}

/**
 * The in-flight cache surface: it coalesces concurrent loads and keeps no
 * value, so it has no `set` — a stored value would never expire.
 */
export type InFlightCache<T> = Pick<MemoryCache<T>, "getOrRun" | "peekPending">;

/**
 * A cache that only coalesces concurrent loads: it never keeps a value, so it
 * needs neither a TTL nor an eviction limit. `getOrRun` shares one in-flight
 * load per key; `peekPending` awaits its settlement.
 *
 * The returned type has no `set`: a stored value would never expire, so the
 * cache would grow for the life of the process.
 */
export function createInFlightCache<T>(): InFlightCache<T> {
	return new MemoryCache<T>({ ttlMs: -1, maxSize: -1 });
}
