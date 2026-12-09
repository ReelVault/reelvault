import { describe, expect, test } from "bun:test";
import { mergeTimings, type TimingsFile, timingsDrift } from "./test-timings.script";

function timings(files: Record<string, number>): TimingsFile {
	return { version: 1, files };
}

describe("mergeTimings", () => {
	test("unions the files each shard ran", () => {
		expect(mergeTimings([timings({ "a.test.ts": 10, "b.test.ts": 20 }), timings({ "c.test.ts": 30 })])).toEqual({
			timings: { version: 1, files: { "a.test.ts": 10, "b.test.ts": 20, "c.test.ts": 30 } },
			duplicates: [],
		});
	});

	test("names a file that two shards both timed", () => {
		expect(mergeTimings([timings({ "a.test.ts": 10 }), timings({ "a.test.ts": 20 })]).duplicates).toEqual(["a.test.ts"]);
	});
});

describe("timingsDrift", () => {
	test("reports a test file no shard ran", () => {
		expect(timingsDrift(timings({ "a.test.ts": 10 }), new Set(["a.test.ts", "b.test.ts"]))).toEqual({ missing: ["b.test.ts"], extra: [] });
	});

	test("reports a timing for a file that no longer exists", () => {
		expect(timingsDrift(timings({ "gone.test.ts": 10 }), new Set())).toEqual({ missing: [], extra: ["gone.test.ts"] });
	});

	test("reports no drift when the shards ran exactly the test files", () => {
		expect(timingsDrift(timings({ "a.test.ts": 10 }), new Set(["a.test.ts"]))).toEqual({ missing: [], extra: [] });
	});
});
