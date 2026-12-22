import { describe, expect, test } from "bun:test";

import { sleep } from "bun";

import { measure, measureAsync } from "./micro.utils";

describe("measure", () => {
	test("samples adaptively and reports batch, RSE, outliers and trend", () => {
		let calls = 0;
		const result = measure(
			"noop",
			() => {
				calls++;
			},
			{ warmup: 2, maxTimeMs: 100 },
		);
		expect(result.timesMs.length).toBeGreaterThanOrEqual(12);
		expect(result.batch).toBeGreaterThanOrEqual(1);
		expect(result.rsePercent).toBeGreaterThanOrEqual(0);
		expect(result.outliers?.mild).toBeGreaterThanOrEqual(0);
		expect(result.outliers?.severe).toBeGreaterThanOrEqual(0);
		expect(result.trendPercent).toBeDefined();
		expect(result.lag1Autocorrelation).toBeDefined();
		expect(typeof result.bimodalHint).toBe("boolean");
		expect(calls).toBeGreaterThan(result.timesMs.length);
	});

	test("a fixed iteration count is honored and every sample is kept", () => {
		const result = measure("fixed", () => 42, { warmup: 0, iterations: 20 });
		expect(result.timesMs).toHaveLength(20);
	});

	test("every operation call gets a distinct iteration index, batched or not", () => {
		const seen: number[] = [];
		measure(
			"indexed",
			(iteration) => {
				seen.push(iteration);
			},
			{ warmup: 1, iterations: 3 },
		);
		expect(seen[0]).toBe(0);
		expect(new Set(seen).size).toBe(seen.length);
	});
});

describe("measureAsync", () => {
	test("times async operations with the same diagnostics", async () => {
		const result = await measureAsync(
			"sleep",
			async () => {
				await sleep(1);
			},
			{ warmup: 1, iterations: 5 },
		);
		expect(result.timesMs).toHaveLength(5);
		expect(result.rsePercent).toBeGreaterThanOrEqual(0);
		expect(result.batch).toBeGreaterThanOrEqual(1);
	});
});
