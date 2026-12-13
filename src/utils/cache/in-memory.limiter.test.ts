import { expect, test } from "bun:test";
import { serverConfig } from "@/config/server/server.config";
import { checkProperty, custom } from "../../../tests/helpers/property.helper";
import { InMemoryRateLimiter } from "./in-memory.limiter";

/** Runs `body` with a small bucket cap so the capacity path is reachable; restores the shared config afterwards. */
function withMaxBuckets<T>(maxBuckets: number, body: () => T): T {
	const original = serverConfig.api.rateLimit.maxBuckets;
	serverConfig.api.rateLimit.maxBuckets = maxBuckets;
	try {
		return body();
	} finally {
		serverConfig.api.rateLimit.maxBuckets = original;
	}
}

test("a bucket whose window is longer than the sweep interval survives a sweep", () => {
	const limiter = new InMemoryRateLimiter();
	const windowMs = 10 * 60_000;

	expect(limiter.consume("k", 1, windowMs, 0).allowed).toBe(true);
	// Sweep 70 s later — past the 60 s cleanup interval but well inside the 10 min window.
	limiter.sweep(70_000);

	const second = limiter.consume("k", 1, windowMs, 70_000);
	expect(second.allowed).toBe(false);
});

test("InMemoryRateLimiter keeps buckets in LRU order and evicts the least recently accessed", () => {
	const limiter = new InMemoryRateLimiter();
	const windowMs = 60_000;

	// Three buckets, then touch k1 so k2 is the least recently accessed.
	limiter.consume("k1", 10, windowMs, 1000);
	limiter.consume("k2", 10, windowMs, 2000);
	limiter.consume("k3", 10, windowMs, 3000);

	// Touch k1 so it becomes newer than k2
	limiter.consume("k1", 10, windowMs, 4000);

	// Public evictOldest: k2 should be evicted (oldest access was 2000, k1 was 4000, k3 was 3000)
	limiter.evictOldest();

	expect(limiter.peek("k2", 10, 4000)).toBeUndefined();
	expect(limiter.peek("k1", 10, 4000)?.count).toBe(2);
	expect(limiter.peek("k3", 10, 4000)?.count).toBe(1);
});

test("evicts an untouched bucket before a bucket touched at the same time", () => {
	const limiter = new InMemoryRateLimiter();
	const windowMs = 60_000;

	limiter.consume("k1", 10, windowMs, 1000);
	limiter.consume("k2", 10, windowMs, 1000);
	limiter.consume("k3", 10, windowMs, 1000);
	limiter.consume("k1", 10, windowMs, 1000);

	limiter.evictOldest();

	expect(limiter.peek("k2", 10, 1000)).toBeUndefined();
	expect(limiter.peek("k1", 10, 1000)?.count).toBe(2);
	expect(limiter.peek("k3", 10, 1000)?.count).toBe(1);

	limiter.evictOldest();

	expect(limiter.peek("k3", 10, 1000)).toBeUndefined();
	expect(limiter.peek("k1", 10, 1000)?.count).toBe(2);
});

test("a denied hit counts as the latest access when the oldest bucket is evicted", () => {
	const limiter = new InMemoryRateLimiter();
	const windowMs = 60_000;

	limiter.consume("a", 1, windowMs, 1000);
	limiter.consume("b", 10, windowMs, 2000);
	limiter.consume("c", 10, windowMs, 3000);
	expect(limiter.consume("a", 1, windowMs, 4000).allowed).toBe(false);

	limiter.evictOldest();

	expect(limiter.peek("b", 10, 4000)).toBeUndefined();
	expect(limiter.peek("a", 1, 4000)?.count).toBe(1);
	expect(limiter.peek("c", 10, 4000)?.count).toBe(1);
});

test("a full limiter keeps live buckets and counts new keys in one overflow bucket", () => {
	withMaxBuckets(3, () => {
		const limiter = new InMemoryRateLimiter();
		const windowMs = 60_000;

		limiter.consume("victim", 2, windowMs, 1000);
		limiter.consume("other", 2, windowMs, 1000);

		// The cap reserves one slot for the shared overflow bucket.
		expect(limiter.consume("third", 2, 1000, 1000).allowed).toBe(true);
		expect(limiter.consume("fourth", 2, 1000, 1000).allowed).toBe(true);
		expect(limiter.consume("fifth", 2, 1000, 1000).allowed).toBe(false);

		// Neither live bucket was evicted to make room for the overflow keys.
		expect(limiter.peek("victim", 2, 1000)?.count).toBe(1);
		expect(limiter.peek("other", 2, 1000)?.count).toBe(1);
		expect(limiter.consume("victim", 2, windowMs, 1000).allowed).toBe(true);
		expect(limiter.peek("victim", 2, 1000)?.count).toBe(2);

		// Once the shared overflow window ends, a new key gets a fresh bucket.
		expect(limiter.consume("fifth", 2, 1000, 2500).allowed).toBe(true);
	});
});

test("expired buckets are dropped before the overflow bucket is used", () => {
	withMaxBuckets(4, () => {
		const limiter = new InMemoryRateLimiter();

		limiter.consume("live", 5, 60_000, 1000);
		limiter.consume("expired-a", 5, 1000, 1000);
		limiter.consume("expired-b", 5, 1000, 1000);

		// At the cap, the two expired buckets are swept, so "fresh" gets its own bucket.
		expect(limiter.consume("fresh", 5, 60_000, 2000).allowed).toBe(true);
		expect(limiter.peek("fresh", 5, 2000)?.count).toBe(1);
		expect(limiter.peek("live", 5, 2000)?.count).toBe(1);

		// The normal slots are full again, so a second unseen key shares the overflow bucket.
		expect(limiter.consume("fresh-2", 5, 60_000, 2000).allowed).toBe(true);
		expect(limiter.consume("fresh-3", 5, 60_000, 2000).allowed).toBe(true);
		expect(limiter.peek("fresh-3", 5, 2000)?.count).toBe(1);
		expect(limiter.peek("fresh-2", 5, 2000)?.count).toBe(1);
		expect(limiter.peek("live", 5, 2000)?.count).toBe(1);
	});
});

test("a key pooled into the overflow bucket at capacity still reads as used, so a lockout built on peek can fire", () => {
	withMaxBuckets(3, () => {
		const limiter = new InMemoryRateLimiter();
		limiter.consume("a", 10, 60_000, 0);
		limiter.consume("b", 10, 60_000, 0);
		for (let attempt = 0; attempt < 4; attempt++) limiter.consume("late-comer", 10, 60_000, 0);

		expect(limiter.peek("late-comer", 10, 0)).toMatchObject({ count: 4, remaining: 6 });
	});
});

interface ModelBucket {
	startedAt: number;
	count: number;
	windowMs: number;
}

function modelConsume(
	model: Map<string, ModelBucket>,
	key: string,
	max: number,
	windowMs: number,
	now: number,
): { allowed: boolean; remaining: number; resetMs: number } {
	const current = model.get(key);
	if (!current || now - current.startedAt >= current.windowMs) {
		model.set(key, { startedAt: now, count: 1, windowMs });

		return { allowed: true, remaining: max - 1, resetMs: windowMs };
	}

	const resetMs = current.windowMs - (now - current.startedAt);
	if (current.count >= max) return { allowed: false, remaining: 0, resetMs };

	current.count += 1;

	return { allowed: true, remaining: max - current.count, resetMs };
}

test("matches the reference token-bucket model over random consume, peek and reset sequences", () => {
	type Operation =
		| { kind: "consume"; key: string; max: number; windowMs: number }
		| { kind: "peek"; key: string }
		| { kind: "reset"; key: string }
		| { kind: "advance"; ms: number };

	checkProperty(
		custom((random) => {
			const key = () => `k${Math.floor(random() * 4)}`;

			return {
				operations: Array.from({ length: 1 + Math.floor(random() * 40) }, (): Operation => {
					const pick = Math.floor(random() * 5);
					if (pick === 0) return { kind: "advance", ms: Math.floor(random() * 50) };
					if (pick === 1) return { kind: "peek", key: key() };
					if (pick === 2) return { kind: "reset", key: key() };
					if (pick === 3)
						return { kind: "consume", key: key(), max: 1 + Math.floor(random() * 5), windowMs: 1 + Math.floor(random() * 100) };

					return { kind: "consume", key: key(), max: 1 + Math.floor(random() * 5), windowMs: 1 + Math.floor(random() * 100) };
				}),
			};
		}),
		({ operations }) => {
			const limiter = new InMemoryRateLimiter();
			const model = new Map<string, ModelBucket>();
			let now = 0;

			for (const operation of operations) {
				switch (operation.kind) {
					case "advance":
						now += operation.ms;
						break;
					case "reset":
						limiter.reset(operation.key);
						model.delete(operation.key);
						break;
					case "peek": {
						const bucket = model.get(operation.key);
						const live = bucket && now - bucket.startedAt < bucket.windowMs ? bucket : undefined;
						const expected = live
							? { count: live.count, remaining: Math.max(0, 10 - live.count), resetMs: live.windowMs - (now - live.startedAt) }
							: undefined;
						expect(limiter.peek(operation.key, 10, now)).toEqual(expected);
						break;
					}
					case "consume": {
						const actual = limiter.consume(operation.key, operation.max, operation.windowMs, now);
						const expected = modelConsume(model, operation.key, operation.max, operation.windowMs, now);
						expect(actual).toEqual(expected);
						break;
					}
					default:
						throw new Error(`Unhandled operation: ${JSON.stringify(operation)}`);
				}
			}
		},
		{ runs: 300, seed: 0x4c494d49 },
	);
});

test("a reset gives the key a fresh full budget", () => {
	checkProperty(
		custom((random) => ({ max: 1 + Math.floor(random() * 5), hits: Math.floor(random() * 10) })),
		({ max, hits }) => {
			const limiter = new InMemoryRateLimiter();
			for (let hit = 0; hit < hits; hit++) limiter.consume("profile-unlock", max, 60_000, 0);

			limiter.reset("profile-unlock");

			expect(limiter.peek("profile-unlock", max, 0)).toBeUndefined();
			expect(limiter.consume("profile-unlock", max, 60_000, 0)).toEqual({ allowed: true, remaining: max - 1, resetMs: 60_000 });
		},
		{ runs: 300, seed: 0x52455345 },
	);
});
