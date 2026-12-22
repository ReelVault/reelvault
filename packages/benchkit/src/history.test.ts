import { describe, expect, test } from "bun:test";

import { parseHistoryLines, summarizeHistory } from "./history.utils";

function line(value: number, at = "2026-01-01T00:00:00Z"): string {
	return JSON.stringify({ at, file: "db", kind: "bench", name: "browse", metric: "p50 ms", value, higherIsBetter: false });
}

describe("history", () => {
	test("parses unit lines and skips headers or malformed lines", () => {
		const entries = parseHistoryLines([
			JSON.stringify({ schema: "benchkit-history/v1", at: "x" }),
			line(10),
			"{not json",
			JSON.stringify({ at: "x", file: "f", name: "n", kind: "task", ok: true }),
		]);
		expect(entries).toHaveLength(2);
		expect(entries[0]).toMatchObject({ file: "db", name: "browse", value: 10 });
	});

	test("aggregates one series per unit/metric with first, last, median and slope", () => {
		const entries = parseHistoryLines([line(10, "a"), line(12, "b"), line(14, "c")]);
		const [summary] = summarizeHistory(entries);
		expect(summary).toMatchObject({ id: "db/browse/p50 ms", runs: 3, first: 10, last: 14, median: 12 });
		expect(summary?.slopePercent).toBeGreaterThan(0);
	});

	test("a flat series has a zero slope", () => {
		const entries = parseHistoryLines([line(10), line(10), line(10)]);
		expect(summarizeHistory(entries)[0]?.slopePercent).toBe(0);
	});
});
