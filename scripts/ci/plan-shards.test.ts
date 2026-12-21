import { describe, expect, test } from "bun:test";

import { planShard, planWorst, type TimingsFile } from "./plan-shards.script";

function timings(files: Record<string, number>): TimingsFile {
	return { version: 1, files };
}

describe("planShard", () => {
	test("puts the longest files on the lightest shard", () => {
		const record = timings({ "a.test.ts": 10, "b.test.ts": 9, "c.test.ts": 9, "d.test.ts": 1 });
		expect(planShard(record, 1, 2)).toEqual(["a.test.ts", "d.test.ts"]);
		expect(planShard(record, 2, 2)).toEqual(["b.test.ts", "c.test.ts"]);
	});

	test("every file lands on exactly one shard", () => {
		const record = timings({ "a.test.ts": 10, "b.test.ts": 9, "c.test.ts": 9, "d.test.ts": 1 });
		const all = [1, 2, 3].flatMap((shard) => planShard(record, shard, 3));

		expect([...all].toSorted()).toEqual(["a.test.ts", "b.test.ts", "c.test.ts", "d.test.ts"]);
	});

	test("refuses a shard outside the range", () => {
		expect(() => planShard(timings({}), 3, 2)).toThrow("shard 3 is outside 1..2");
	});
});

describe("planWorst", () => {
	test("finds the optimal split of an uneven record", () => {
		const record = timings({ "a.test.ts": 10, "b.test.ts": 9, "c.test.ts": 9, "d.test.ts": 1 });
		// 29ms over 2 shards: the best split is {10,1} | {9,9} = 18 (the 15 lower bound is unreachable).
		expect(planWorst(record, 2)).toBe(18);
	});
});
