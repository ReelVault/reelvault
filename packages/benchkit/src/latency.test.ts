import { describe, expect, test } from "bun:test";

import { percentile, summarizeLatencies } from "./latency.utils";

describe("percentile", () => {
	test("returns 0 for an empty sample", () => {
		expect(percentile([], 50)).toBe(0);
	});

	test("nearest-rank: p50 of 1..4 is 2", () => {
		expect(percentile([4, 1, 3, 2], 50)).toBe(2);
	});

	test("nearest-rank: p100 is the max, p1 is the min", () => {
		expect(percentile([4, 1, 3, 2], 100)).toBe(4);
		expect(percentile([4, 1, 3, 2], 1)).toBe(1);
	});

	test("p ≤ 0 is the minimum, not zero", () => {
		expect(percentile([4, 1, 3, 2], 0)).toBe(1);
		expect(percentile([4, 1, 3, 2], -5)).toBe(1);
	});

	test("matches R quantile(type = 1) on a case table", () => {
		// R: quantile(c(4,1,3,2), c(0,.25,.5,.75,1), type = 1) → 1 1 2 3 4
		expect([0, 25, 50, 75, 100].map((p) => percentile([4, 1, 3, 2], p))).toEqual([1, 1, 2, 3, 4]);
		// R: quantile(10:50 by 10, c(.1,.5,.9,.99), type = 1) → 10 30 50 50
		expect([10, 50, 90, 99].map((p) => percentile([10, 20, 30, 40, 50], p))).toEqual([10, 30, 50, 50]);
	});
});

describe("summarizeLatencies", () => {
	test("empty sample yields zeroed stats", () => {
		expect(summarizeLatencies([])).toEqual({ count: 0, meanMs: 0, p50Ms: 0, p95Ms: 0, p99Ms: 0, maxMs: 0 });
	});

	test("computes mean, percentiles and max", () => {
		const stats = summarizeLatencies([1, 2, 3, 4, 5]);
		expect(stats.count).toBe(5);
		expect(stats.meanMs).toBe(3);
		expect(stats.p50Ms).toBe(3);
		expect(stats.p95Ms).toBe(5);
		expect(stats.p99Ms).toBe(5);
		expect(stats.maxMs).toBe(5);
	});
});
