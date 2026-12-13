import { serverConfig } from "@/config/server/server.config";

/**
 * Every key that arrives after the map is full shares an overflow bucket — one
 * per window length, so a pooled key inherits the window of its own route, never
 * another route's. The NUL prefix cannot collide with a normal key (those never
 * contain NUL), and the reserved slot keeps a live client's login/2FA counter
 * from being evicted to make room. The number of distinct windows behind one
 * limiter is small and fixed by its callers, so the variant count stays bounded.
 */
const OVERFLOW_BUCKET_PREFIX = "\u0000overflow:";

function overflowBucketKey(windowMs: number): string {
	return `${OVERFLOW_BUCKET_PREFIX}${windowMs}`;
}

interface Bucket {
	startedAt: number;
	lastAccess: number;
	accessOrder: number;
	count: number;
	windowMs: number;
}

interface RateLimitResult {
	allowed: boolean;
	remaining: number;
	resetMs: number;
}

export class InMemoryRateLimiter {
	private readonly buckets = new Map<string, Bucket>();
	private accessCounter = 0;
	/** Sweeps run from `consume` at most once per cleanup window. A timer would outlive the server's shutdown. */
	private lastSweepAt = 0;
	/** The at-cap sweep is throttled too: a flood of new keys must not rescan the full map per request. */
	private lastCapacitySweepAt = Number.NEGATIVE_INFINITY;

	consume(key: string, max: number, windowMs: number, now = Date.now()): RateLimitResult {
		// A budget below one request can never allow a hit; refuse without
		// spending a bucket (or letting a first hit slip through with a
		// negative remaining count).
		if (max < 1) return { allowed: false, remaining: 0, resetMs: windowMs };

		if (now - this.lastSweepAt >= serverConfig.api.rateLimit.cleanupWindowMs) {
			this.lastSweepAt = now;
			this.sweep(now);
		}

		const current = this.buckets.get(key);
		if (!current || now - current.startedAt >= current.windowMs) {
			if (current) this.buckets.delete(key);

			const targetKey = this.bucketKeyForNewEntry(key, windowMs, now);
			const target = this.buckets.get(targetKey);
			// The overflow bucket may already hold other clients' requests; add to
			// its counter instead of replacing it — unless its own window elapsed.
			if (target && now - target.startedAt < target.windowMs) return this.recordHit(target, max, now);

			return this.startBucket(targetKey, max, windowMs, now);
		}

		return this.recordHit(current, max, now);
	}

	/**
	 * A new key gets its own bucket while room remains. At the cap, expired
	 * buckets are dropped first; if every bucket is still live the request goes
	 * to the shared overflow bucket instead of evicting another client's counter.
	 */
	private bucketKeyForNewEntry(key: string, windowMs: number, now: number): string {
		// One slot stays reserved for the overflow buckets.
		const normalCapacity = Math.max(0, serverConfig.api.rateLimit.maxBuckets - 1);
		if (this.buckets.size < normalCapacity) return key;

		if (now - this.lastCapacitySweepAt >= serverConfig.api.rateLimit.cleanupWindowMs) {
			this.lastCapacitySweepAt = now;
			this.sweep(now);
		}

		return this.buckets.size < normalCapacity ? key : overflowBucketKey(windowMs);
	}

	private startBucket(key: string, max: number, windowMs: number, now: number): RateLimitResult {
		this.buckets.set(key, { startedAt: now, lastAccess: now, accessOrder: ++this.accessCounter, count: 1, windowMs });

		return { allowed: true, remaining: max - 1, resetMs: windowMs };
	}

	private recordHit(bucket: Bucket, max: number, now: number): RateLimitResult {
		// No relink: Map order does not track recency. evictOldest scans lastAccess/accessOrder instead.
		bucket.lastAccess = now;
		bucket.accessOrder = ++this.accessCounter;
		const resetMs = bucket.windowMs - (now - bucket.startedAt);

		if (bucket.count >= max) return { allowed: false, remaining: 0, resetMs };

		bucket.count += 1;

		return { allowed: true, remaining: max - bucket.count, resetMs };
	}

	/**
	 * The state of a key without consuming from it: how many hits it already
	 * took, how many are left, and when its window ends. Undefined when the key
	 * was never used or its window has passed. `windowMs` names the caller's
	 * window so a pooled key reads its own window's overflow bucket; without
	 * it the fullest live overflow bucket answers (fail-closed for lockouts).
	 */
	peek(key: string, max: number, now = Date.now(), windowMs?: number): { count: number; remaining: number; resetMs: number } | undefined {
		// A key that has no bucket of its own was pooled into an overflow bucket once the limiter filled up, so its
		// real state is that bucket's: reading "never used" there would let a lockout built on peek never fire.
		const own = this.buckets.get(key);
		if (own) {
			if (now - own.startedAt >= own.windowMs) return undefined;

			return this.peekResult(own, max, now);
		}

		const pooled = windowMs === undefined ? this.fullestLiveOverflowBucket(now) : this.buckets.get(overflowBucketKey(windowMs));
		if (!pooled || now - pooled.startedAt >= pooled.windowMs) return undefined;

		return this.peekResult(pooled, max, now);
	}

	private peekResult(bucket: Bucket, max: number, now: number): { count: number; remaining: number; resetMs: number } {
		return {
			count: bucket.count,
			remaining: Math.max(0, max - bucket.count),
			resetMs: bucket.windowMs - (now - bucket.startedAt),
		};
	}

	private fullestLiveOverflowBucket(now: number): Bucket | undefined {
		let fullest: Bucket | undefined;
		for (const [key, bucket] of this.buckets) {
			if (!key.startsWith(OVERFLOW_BUCKET_PREFIX)) continue;
			if (now - bucket.startedAt >= bucket.windowMs) continue;
			if (!fullest || bucket.count > fullest.count) fullest = bucket;
		}

		return fullest;
	}

	/** Forgets one key, e.g. after a successful login so earlier typos do not count against the next sign-in. */
	reset(key: string): void {
		this.buckets.delete(key);
	}

	clear(): void {
		this.buckets.clear();
	}

	evictOldest(): void {
		let oldestKey: string | undefined;
		let oldestLastAccess = Number.POSITIVE_INFINITY;
		let oldestAccessOrder = Number.POSITIVE_INFINITY;
		for (const [key, bucket] of this.buckets) {
			if (bucket.lastAccess < oldestLastAccess || (bucket.lastAccess === oldestLastAccess && bucket.accessOrder < oldestAccessOrder)) {
				oldestKey = key;
				oldestLastAccess = bucket.lastAccess;
				oldestAccessOrder = bucket.accessOrder;
			}
		}
		if (oldestKey !== undefined) this.buckets.delete(oldestKey);
	}

	sweep(now: number): void {
		// Expire against each bucket's OWN window — the sweep interval
		// (cleanupWindowMs) can be shorter than a route's window, and deleting a
		// live bucket would silently reset its counter.
		for (const [key, bucket] of this.buckets) {
			if (now - bucket.startedAt >= bucket.windowMs) this.buckets.delete(key);
		}
	}
}
