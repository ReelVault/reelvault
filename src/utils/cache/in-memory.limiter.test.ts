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

test("pooled keys of different routes use separate overflow buckets", () => {
	withMaxBuckets(3, () => {
		const limiter = new InMemoryRateLimiter();
		const windowMs = 60_000;

		limiter.consume("victim", 10, windowMs, 1000);
		limiter.consume("other", 10, windowMs, 1000);

		expect(limiter.consume("route-a-key-1", 2, windowMs, 1000, "route-a")).toEqual({ allowed: true, remaining: 1, resetMs: windowMs });
		expect(limiter.consume("route-a-key-2", 2, windowMs, 1000, "route-a").allowed).toBe(true);
		expect(limiter.consume("route-a-key-3", 2, windowMs, 1000, "route-a").allowed).toBe(false);

		expect(limiter.consume("route-b-key", 2, windowMs, 1000, "route-b")).toEqual({ allowed: true, remaining: 1, resetMs: windowMs });
		expect(limiter.peek("route-a-key-2", 2, 1000, windowMs, "route-a")).toEqual({ count: 2, remaining: 0, resetMs: windowMs });
		expect(limiter.peek("route-b-key", 2, 1000, windowMs, "route-b")).toEqual({ count: 1, remaining: 1, resetMs: windowMs });
	});
});

test("pooled keys keep their own window instead of inheriting the first overflow route's window", () => {
	withMaxBuckets(3, () => {
		const limiter = new InMemoryRateLimiter();
		limiter.consume("victim", 10, 60_000, 1000);
		limiter.consume("other", 10, 60_000, 1000);

		// The short-window route reaches the shared overflow first and spends it.
		expect(limiter.consume("pooled-short", 2, 1000, 1000)).toEqual({ allowed: true, remaining: 1, resetMs: 1000 });
		expect(limiter.consume("pooled-short-2", 2, 1000, 1000).allowed).toBe(true);
		expect(limiter.consume("pooled-short-3", 2, 1000, 1000).allowed).toBe(false);

		// A pooled key of a long-window route gets its own overflow bucket, not the short one's reset.
		expect(limiter.consume("pooled-long", 5, 900_000, 1000)).toEqual({ allowed: true, remaining: 4, resetMs: 900_000 });

		// The short overflow expiring does not reset the long route's pooled count.
		expect(limiter.peek("pooled-long", 5, 2500, 900_000)).toEqual({ count: 1, remaining: 4, resetMs: 898_500 });
		expect(limiter.consume("pooled-long", 5, 900_000, 2500)).toEqual({ allowed: true, remaining: 3, resetMs: 898_500 });

		// The short route's pooled key starts fresh once its own window ends.
		expect(limiter.consume("pooled-short", 2, 1000, 2500)).toEqual({ allowed: true, remaining: 1, resetMs: 1000 });

		// A windowless peek reads the fullest live overflow bucket, so a lockout still fires fail-closed.
		expect(limiter.peek("pooled-short", 2, 2500)).toEqual({ count: 2, remaining: 0, resetMs: 898_500 });
	});
});

test("a budget below one request refuses the first hit and spends no bucket", () => {
	const limiter = new InMemoryRateLimiter();

	expect(limiter.consume("zero", 0, 60_000, 1000)).toEqual({ allowed: false, remaining: 0, resetMs: 60_000 });
	expect(limiter.consume("fraction", 0.5, 60_000, 1000)).toEqual({ allowed: false, remaining: 0, resetMs: 60_000 });
	expect(limiter.peek("zero", 5, 1000)).toBeUndefined();
	expect(limiter.peek("fraction", 5, 1000)).toBeUndefined();
	expect(limiter.consume("zero", 5, 60_000, 1000)).toEqual({ allowed: true, remaining: 4, resetMs: 60_000 });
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

interface ReferenceModel {
	buckets: Map<string, ModelBucket>;
	lastSweepAt: number;
	lastCapacitySweepAt: number;
}

type ModelOperation =
	| { kind: "consume"; key: string; max: number; windowMs: number }
	| { kind: "peek"; key: string; windowMs: number }
	| { kind: "reset"; key: string }
	| { kind: "advance"; ms: number };

function createReferenceModel(): ReferenceModel {
	return { buckets: new Map(), lastSweepAt: 0, lastCapacitySweepAt: Number.NEGATIVE_INFINITY };
}

function modelOverflowKey(windowMs: number): string {
	return `\u0000overflow:default:${windowMs}`;
}

function sweepModel(model: ReferenceModel, now: number): void {
	for (const [key, bucket] of model.buckets) {
		if (now - bucket.startedAt >= bucket.windowMs) model.buckets.delete(key);
	}
}

function modelRecordHit(bucket: ModelBucket, max: number, now: number): { allowed: boolean; remaining: number; resetMs: number } {
	const resetMs = bucket.windowMs - (now - bucket.startedAt);
	if (bucket.count >= max) return { allowed: false, remaining: 0, resetMs };

	bucket.count += 1;

	return { allowed: true, remaining: max - bucket.count, resetMs };
}

function modelBucketKeyForNewEntry(model: ReferenceModel, key: string, windowMs: number, now: number): string {
	const normalCapacity = Math.max(0, serverConfig.api.rateLimit.maxBuckets - 1);
	if (model.buckets.size < normalCapacity) return key;

	if (now - model.lastCapacitySweepAt >= serverConfig.api.rateLimit.cleanupWindowMs) {
		model.lastCapacitySweepAt = now;
		sweepModel(model, now);
	}

	return model.buckets.size < normalCapacity ? key : modelOverflowKey(windowMs);
}

function modelConsume(
	model: ReferenceModel,
	key: string,
	max: number,
	windowMs: number,
	now: number,
): { allowed: boolean; remaining: number; resetMs: number } {
	if (now - model.lastSweepAt >= serverConfig.api.rateLimit.cleanupWindowMs) {
		model.lastSweepAt = now;
		sweepModel(model, now);
	}

	const current = model.buckets.get(key);
	if (!current || now - current.startedAt >= current.windowMs) {
		if (current) model.buckets.delete(key);

		const targetKey = modelBucketKeyForNewEntry(model, key, windowMs, now);
		const target = model.buckets.get(targetKey);
		if (target && now - target.startedAt < target.windowMs) return modelRecordHit(target, max, now);

		model.buckets.set(targetKey, { startedAt: now, count: 1, windowMs });

		return { allowed: true, remaining: max - 1, resetMs: windowMs };
	}

	return modelRecordHit(current, max, now);
}

function modelPeek(
	model: ReferenceModel,
	key: string,
	windowMs: number,
	now: number,
): { count: number; remaining: number; resetMs: number } | undefined {
	const own = model.buckets.get(key);
	const bucket = own ?? model.buckets.get(modelOverflowKey(windowMs));
	if (!bucket || now - bucket.startedAt >= bucket.windowMs) return undefined;

	return { count: bucket.count, remaining: Math.max(0, 10 - bucket.count), resetMs: bucket.windowMs - (now - bucket.startedAt) };
}

function applyModelReset(limiter: InMemoryRateLimiter, model: ReferenceModel, operation: Extract<ModelOperation, { kind: "reset" }>): void {
	limiter.reset(operation.key);
	model.buckets.delete(operation.key);
}

test("matches the reference token-bucket model over random consume, peek and reset sequences", () => {
	// A four-bucket cap keeps the overflow path inside the random sequences: the model
	// then has to agree on which keys pool into which window's overflow bucket.
	withMaxBuckets(4, () =>
		checkProperty(
			custom((random) => {
				const key = () => `k${Math.floor(random() * 4)}`;

				return {
					operations: Array.from({ length: 1 + Math.floor(random() * 40) }, (): ModelOperation => {
						const pick = Math.floor(random() * 5);
						if (pick === 0) return { kind: "advance", ms: Math.floor(random() * 50) };
						if (pick === 1) return { kind: "peek", key: key(), windowMs: 1 + Math.floor(random() * 100) };
						if (pick === 2) return { kind: "reset", key: key() };
						if (pick === 3)
							return { kind: "consume", key: key(), max: 1 + Math.floor(random() * 5), windowMs: 1 + Math.floor(random() * 100) };

						return { kind: "consume", key: key(), max: 1 + Math.floor(random() * 5), windowMs: 1 + Math.floor(random() * 100) };
					}),
				};
			}),
			({ operations }) => {
				const limiter = new InMemoryRateLimiter();
				const model = createReferenceModel();
				let now = 0;

				for (const operation of operations) {
					switch (operation.kind) {
						case "advance":
							now += operation.ms;
							break;
						case "reset":
							applyModelReset(limiter, model, operation);
							break;
						case "peek":
							expect(limiter.peek(operation.key, 10, now, operation.windowMs)).toEqual(
								modelPeek(model, operation.key, operation.windowMs, now),
							);
							break;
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
		),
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
