import { describe, expect, test } from "bun:test";

import { mergeTimings, seedTimings, timingsDrift, type TimingsFile, verifyDrift } from "./test-timings.script";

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

	test("moves a weight halfway toward the new measurement", () => {
		expect(mergeTimings([timings({ "a.test.ts": 30 })], timings({ "a.test.ts": 10 })).timings.files).toEqual({ "a.test.ts": 20 });
	});

	test("drops a file no shard measured", () => {
		expect(mergeTimings([timings({ "a.test.ts": 10 })], timings({ "gone.test.ts": 10 })).timings.files).toEqual({ "a.test.ts": 10 });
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

describe("verifyDrift", () => {
	test("a partial run may leave files out but never reports one the suite does not have", () => {
		expect(verifyDrift({ missing: ["b.test.ts"], extra: [] }, true)).toEqual({ missing: [], extra: [] });
		expect(verifyDrift({ missing: [], extra: ["gone.test.ts"] }, true)).toEqual({ missing: [], extra: ["gone.test.ts"] });
	});

	test("a full run must account for every file", () => {
		expect(verifyDrift({ missing: ["b.test.ts"], extra: [] }, false)).toEqual({ missing: ["b.test.ts"], extra: [] });
	});
});

describe("seedTimings", () => {
	test("gives an unrecorded file the heaviest recorded time", () => {
		expect(seedTimings(timings({ "a.test.ts": 10, "b.test.ts": 40 }), new Set(["a.test.ts", "b.test.ts", "new.test.ts"]))).toEqual(
			timings({ "a.test.ts": 10, "b.test.ts": 40, "new.test.ts": 40 }),
		);
	});

	test("keeps a recorded time", () => {
		expect(seedTimings(timings({ "a.test.ts": 10 }), new Set(["a.test.ts"])).files).toEqual({ "a.test.ts": 10 });
	});

	test("drops stale paths and gives every file a positive weight when the record is empty", () => {
		expect(seedTimings(timings({ "gone.test.ts": 99, "a.test.ts": 10 }), new Set(["a.test.ts", "new.test.ts"])).files).toEqual({
			"a.test.ts": 10,
			"new.test.ts": 10,
		});
		expect(seedTimings(timings({}), new Set(["a.test.ts", "b.test.ts"])).files).toEqual({ "a.test.ts": 1, "b.test.ts": 1 });
	});
});
