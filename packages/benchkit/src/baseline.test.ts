import { describe, expect, test } from "bun:test";

import {
	type BaselineEntry,
	type BenchBaselineEntry,
	benjaminiHochberg,
	bootstrapMedianDeltaCi,
	compareBaselineEntry,
	compareTaskMetrics,
	compareWithBaseline,
	mannWhitneyZ,
	normalizeBaselineFile,
	type TaskBaselineEntry,
	twoSidedPValue,
} from "./baseline.utils";
import { metric, type TaskMetrics } from "./metrics.utils";

function entry(file: string, name: string, samples: number[]): BenchBaselineEntry {
	return { kind: "bench", file, name, samples, p50Ms: samples.toSorted((a, b) => a - b)[Math.floor(samples.length / 2)] ?? 0 };
}

function taskEntry(file: string, name: string, metrics: TaskMetrics): TaskBaselineEntry {
	return { kind: "task", file, name, metrics };
}

/** Deterministic normal-ish samples (LCG + Box-Muller), so the acceptance check is reproducible. */
function lcgSamples(seed: number, count: number, mean: number, sigma: number): number[] {
	let state = seed >>> 0;
	const random = (): number => {
		state = (state * 1664525 + 1013904223) >>> 0;

		return state / 2 ** 32;
	};

	return Array.from({ length: count }, () => {
		const u = Math.max(random(), 1e-12);
		const v = random();

		return mean + Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v) * sigma;
	});
}

function coefficientOfVariation(values: readonly number[]): number {
	const mean = values.reduce((total, value) => total + value, 0) / values.length;
	const variance = values.reduce((total, value) => total + (value - mean) ** 2, 0) / Math.max(values.length - 1, 1);

	return (Math.sqrt(variance) / mean) * 100;
}

describe("mannWhitneyZ", () => {
	test("matches the published scipy example", () => {
		// scipy.stats.mannwhitneyu([19,22,16,29,24], [20,11,17,12]) → z = 1.7146428199482247.
		expect(mannWhitneyZ([19, 22, 16, 29, 24], [20, 11, 17, 12])).toBeCloseTo(1.7146428199482247, 10);
	});

	test("identical distributions give a z of exactly zero", () => {
		const samples = Array.from({ length: 40 }, (_, i) => 10 + (i % 3) * 0.01);
		expect(mannWhitneyZ(samples, samples)).toBe(0);
	});

	test("clearly shifted distributions give a large |z|", () => {
		const a = Array.from({ length: 30 }, (_, i) => 9 + (i % 5) * 0.01);
		const b = Array.from({ length: 30 }, (_, i) => 11 + (i % 5) * 0.01);
		expect(Math.abs(mannWhitneyZ(a, b))).toBeGreaterThan(4);
	});
});

describe("compareBaselineEntry", () => {
	const baseline = entry("db", "browse", [10, 10.1, 10, 9.9, 10, 10.1, 10, 10, 10.2, 10]);

	test("clear improvement → faster", () => {
		const current = entry("db", "browse", [9, 9.1, 9, 8.9, 9, 9.1, 9, 9, 9.2, 9]);
		expect(compareBaselineEntry(current, baseline).verdict).toBe("faster");
	});

	test("clear regression → slower", () => {
		const current = entry("db", "browse", [12, 12.1, 12, 11.9, 12, 12.1, 12, 12, 12.2, 12]);
		expect(compareBaselineEntry(current, baseline).verdict).toBe("slower");
	});

	test("a zero baseline registers a change instead of unchanged", () => {
		const zero = entry(
			"db",
			"errors",
			Array.from({ length: 10 }, () => 0),
		);
		const current = entry(
			"db",
			"errors",
			Array.from({ length: 10 }, () => 5),
		);
		const result = compareBaselineEntry(current, zero);
		expect(result.deltaPercent).not.toBe(0);
		expect(result.verdict).toBe("slower");
	});

	test("independent run medians replace within-run samples when both sides have them", () => {
		const samples = [10, 11, 9, 10.5, 9.5, 10.2, 9.8, 10.1];
		const baseline: BenchBaselineEntry = { kind: "bench", file: "db", name: "browse", samples, p50Ms: 10, runMedians: [10, 10.1, 9.9, 10] };
		const current: BenchBaselineEntry = { kind: "bench", file: "db", name: "browse", samples, p50Ms: 8, runMedians: [8, 8.1, 7.9, 8] };
		const result = compareBaselineEntry(current, baseline);
		expect(result.samples).toBe(4);
		expect(result.verdict).toBe("faster");
	});

	test("three runs can prove equivalence but never a difference", () => {
		const baseline: BenchBaselineEntry = {
			kind: "bench",
			file: "db",
			name: "browse",
			samples: [10, 10, 10],
			p50Ms: 10,
			runMedians: [10, 10, 10],
		};
		const moved: BenchBaselineEntry = { kind: "bench", file: "db", name: "browse", samples: [8, 8, 8], p50Ms: 8, runMedians: [8, 8, 8] };
		const same: BenchBaselineEntry = {
			kind: "bench",
			file: "db",
			name: "browse",
			samples: [10, 10, 10],
			p50Ms: 10,
			runMedians: [10.05, 10.02, 10.04],
		};
		// The smallest Mann–Whitney p at 3 vs 3 is 0.1, so a difference is inconclusive...
		expect(compareBaselineEntry(moved, baseline).verdict).toBe("inconclusive");
		// ...while the CI can still prove equivalence.
		expect(compareBaselineEntry(same, baseline).verdict).toBe("equivalent");
	});

	test("a negative baseline keeps the direction of the change", () => {
		const baseline = entry(
			"db",
			"gap",
			Array.from({ length: 10 }, () => -10),
		);
		const current = entry(
			"db",
			"gap",
			Array.from({ length: 10 }, () => -5),
		);
		const result = compareBaselineEntry(current, baseline);
		expect(result.deltaPercent).toBe(50);
		expect(result.verdict).toBe("slower");
	});

	test("a delta under the 3% practical threshold is equivalent", () => {
		const current = entry("db", "browse", [10.05, 10.05, 10.06, 10.05, 10.05, 10.04, 10.05, 10.05, 10.05, 10.05]);
		expect(compareBaselineEntry(current, baseline).verdict).toBe("equivalent");
	});

	test("acceptance: a planted 5% regression is caught at CV ≤10% and inconclusive at CV ~20%", () => {
		const lowCvBaseline = entry("db", "planted", lcgSamples(25, 80, 100, 9));
		const lowCvCurrent = entry("db", "planted", lcgSamples(1025, 80, 105, 9));
		const caught = compareBaselineEntry(lowCvCurrent, lowCvBaseline);
		expect(coefficientOfVariation(lowCvBaseline.samples)).toBeLessThanOrEqual(10);
		expect(Math.abs(caught.deltaPercent - 5)).toBeLessThan(0.5);
		expect(caught.verdict).toBe("slower");

		const noisyBaseline = entry("db", "planted", lcgSamples(25, 80, 100, 20));
		const noisyCurrent = entry("db", "planted", lcgSamples(1025, 80, 105, 20));
		const notCaught = compareBaselineEntry(noisyCurrent, noisyBaseline);
		expect(coefficientOfVariation(noisyBaseline.samples)).toBeGreaterThan(15);
		expect(notCaught.verdict).toBe("inconclusive");
		expect(notCaught.mdePercent).toBeGreaterThan(5);
	});

	test("a wide interval below the threshold is inconclusive, not equivalent", () => {
		const spread = entry("db", "spread", [50, 60, 70, 80, 90, 100, 110, 120, 130, 140]);
		const current = entry("db", "spread", [51, 61, 71, 81, 91, 101, 111, 121, 131, 141]);
		const result = compareBaselineEntry(current, spread);
		expect(Math.abs(result.deltaPercent)).toBeLessThan(3);
		expect(result.ciLowPercent).toBeLessThan(-3);
		expect(result.verdict).toBe("inconclusive");
	});

	test("large delta with overlapping scatter → inconclusive", () => {
		const baseline = entry(
			"db",
			"browse",
			Array.from({ length: 11 }, (_, i) => 9 + i * 0.2),
		);
		const current = entry(
			"db",
			"browse",
			Array.from({ length: 11 }, (_, i) => 9.4 + i * 0.2),
		);
		const comparison = compareBaselineEntry(current, baseline);
		expect(comparison.deltaPercent).toBeGreaterThanOrEqual(3);
		expect(comparison.verdict).toBe("inconclusive");
	});

	test("too few current samples → inconclusive regardless of delta", () => {
		const current = entry("db", "browse", [9, 9, 9, 9, 9]);
		expect(compareBaselineEntry(current, baseline).verdict).toBe("inconclusive");
	});
});

describe("compareWithBaseline", () => {
	test("matches by file/name and counts missing", () => {
		const baseline = [entry("db", "browse", [10, 10, 10, 10, 10, 10, 10, 10, 10, 10.1])];
		const current = [entry("db", "browse", [9, 9, 9, 9, 9, 9, 9, 9, 9, 9.1]), entry("db", "browse-new", [9, 9, 9, 9, 9, 9, 9, 9, 9, 9.1])];
		const { comparisons, missingInBaseline } = compareWithBaseline(current, baseline);
		expect(comparisons).toHaveLength(1);
		expect(missingInBaseline).toBe(1);
		expect(comparisons[0]?.verdict).toBe("faster");
	});

	test("compares task metrics by direction and counts kind mismatches", () => {
		const baseline = [taskEntry("http", "http: scenarios", { "c=50 health req/s": metric(1000, true) })];
		const current = [
			taskEntry("http", "http: scenarios", { "c=50 health req/s": metric(1300, true) }),
			entry("http", "http: scenarios", [9, 9, 9]),
		];
		const { comparisons, missingInBaseline } = compareWithBaseline(current, baseline);
		expect(comparisons).toHaveLength(1);
		expect(comparisons[0]?.name).toBe("c=50 health req/s");
		expect(comparisons[0]?.verdict).toBe("faster");
		expect(missingInBaseline).toBe(1);
	});
});

describe("multiple-comparison and uncertainty helpers", () => {
	test("bootstrap CI is deterministic for the same data and moves with the samples", () => {
		const baseline = Array.from({ length: 40 }, (_, index) => 10 + (index % 5) * 0.1);
		const slower = baseline.map((value) => value * 1.2);
		const first = bootstrapMedianDeltaCi(slower, baseline, "db/browse");
		const second = bootstrapMedianDeltaCi(slower, baseline, "db/browse");
		expect(first).toEqual(second);
		expect(first.lowPercent).toBeGreaterThan(0);
		expect(first.highPercent).toBeGreaterThan(first.lowPercent);
	});

	test("is deterministic for the same data and seed key", () => {
		const current = [10, 11, 12, 13, 14, 15, 16, 17];
		const baseline = [9, 10, 11, 12, 13, 14, 15, 16];
		const ci = bootstrapMedianDeltaCi(current, baseline, "golden/unit");
		// Pins the documented contract: same data + same key → same interval (PRNG + percentile).
		expect(ci).toEqual({ lowPercent: -15.384615384615385, highPercent: 40 });
		expect(bootstrapMedianDeltaCi(current, baseline, "golden/unit")).toEqual(ci);
	});

	test("a different seed key moves the interval, and identical samples keep zero inside", () => {
		const current = [10, 11, 12, 13, 14, 15, 16, 17];
		const baseline = [9, 10, 11, 12, 13, 14, 15, 16];
		expect(bootstrapMedianDeltaCi(current, baseline, "other/key")).not.toEqual({
			lowPercent: -15.384615384615385,
			highPercent: 40,
		});
		const identical = bootstrapMedianDeltaCi(current, current, "identical");
		expect(identical.lowPercent).toBeLessThanOrEqual(0);
		expect(identical.highPercent).toBeGreaterThanOrEqual(0);
	});

	test("overlapping samples give a CI that spans zero", () => {
		const baseline = [10, 11, 9, 10.5, 9.5, 10.2, 9.8, 10.1];
		const current = [10, 11, 9, 10.5, 9.5, 10.2, 9.8, 10.1];
		const ci = bootstrapMedianDeltaCi(current, baseline, "db/browse");
		expect(ci.lowPercent).toBeLessThanOrEqual(0);
		expect(ci.highPercent).toBeGreaterThanOrEqual(0);
	});

	test("the p-value matches scipy for the same z and the standard critical values", () => {
		expect(twoSidedPValue(1.7146428199482247)).toBeCloseTo(0.0864107329737, 5);
		expect(twoSidedPValue(1.959964)).toBeCloseTo(0.05, 4);
		expect(twoSidedPValue(2.575829)).toBeCloseTo(0.01, 4);
	});

	test("the step-up clamps every rank to the smallest adjusted value above it", () => {
		expect(benjaminiHochberg([0.01, 0.02, 0.03, 0.04])).toEqual([0.04, 0.04, 0.04, 0.04]);
	});

	test("a non-finite p-value does not poison the smaller ranks", () => {
		expect(benjaminiHochberg([0.01, Number.NaN])).toEqual([0.02, 1]);
	});

	test("Benjamini–Hochberg adjusts toward one and enforces monotonicity", () => {
		// m=4: 0.01→0.04, 0.03→0.06 but clamped by the 0.04*4/3=0.0533 above it,
		// 0.04→0.0533, 0.5→0.5.
		const adjusted = benjaminiHochberg([0.01, 0.04, 0.03, 0.5]);
		expect(adjusted[0]).toBeCloseTo(0.04, 10);
		expect(adjusted[1]).toBeCloseTo(0.05333, 4);
		expect(adjusted[2]).toBeCloseTo(0.05333, 4);
		expect(adjusted[3]).toBe(0.5);
	});

	test("a metric with separated sample ranges gets a verdict, overlapping ranges are inconclusive", () => {
		const baseline = taskEntry("http", "http: scenarios", { "req/s": { value: 1000, higherIsBetter: true, samples: [980, 1000, 1020] } });
		const moved = taskEntry("http", "http: scenarios", { "req/s": { value: 1500, higherIsBetter: true, samples: [1480, 1500, 1520] } });
		const overlapping = taskEntry("http", "http: scenarios", {
			"req/s": { value: 1030, higherIsBetter: true, samples: [1010, 1030, 1050] },
		});
		expect(compareTaskMetrics(moved, baseline).comparisons[0]?.verdict).toBe("faster");
		expect(compareTaskMetrics(overlapping, baseline).comparisons[0]?.verdict).toBe("inconclusive");
	});

	test("baseline units that did not run are counted", () => {
		const baseline = [entry("db", "browse", [10, 10, 10]), entry("db", "search", [5, 5, 5])];
		const current = [entry("db", "browse", [10, 10, 10])];
		const result = compareWithBaseline(current, baseline);
		expect(result.missingInCurrent).toBe(1);
	});

	test("a baseline unit excluded by --only is not counted as missing", () => {
		const baseline = [entry("db", "browse", [10, 10, 10]), entry("db", "search", [5, 5, 5])];
		const current = [entry("db", "browse", [10, 10, 10])];
		const result = compareWithBaseline(current, baseline, { only: /browse/ });
		expect(result.missingInCurrent).toBe(0);
	});

	test("tracks every variant of an A/B comparison against its baseline", () => {
		const baseline: BaselineEntry = {
			kind: "compare",
			file: "db",
			name: "parse",
			equalOk: true,
			variants: { fast: [10, 10, 10, 10, 10, 10, 10, 10], slow: [10, 10, 10, 10, 10, 10, 10, 10] },
		};
		const current: BaselineEntry = {
			kind: "compare",
			file: "db",
			name: "parse",
			equalOk: true,
			variants: { fast: [8, 8, 8, 8, 8, 8, 8, 8], slow: [12, 12, 12, 12, 12, 12, 12, 12] },
		};
		const verdicts = new Map(
			compareWithBaseline([current], [baseline]).comparisons.map((comparison) => [comparison.name, comparison.verdict]),
		);
		expect(verdicts.get("parse fast")).toBe("faster");
		expect(verdicts.get("parse slow")).toBe("slower");
	});

	test("a baseline task entry that did not run is counted as missing too", () => {
		const baseline = [taskEntry("http", "http: load", { "req/s": metric(1000, true) })];
		const result = compareWithBaseline([], baseline);
		expect(result.missingInCurrent).toBe(1);
	});

	test("a lone comparison is still gated by its p-value", () => {
		const baseline = entry("db", "browse", [13.54, 8.3, 14.31, 12.25, 12.93, 5.82, 18.9, 12.56, 18.33, 7.54, 19.41, 13.65]);
		const current = entry("db", "browse", [10.09, 17.91, 17.16, 21.75, 13.75, 14.97, 17.11, 12.17, 16.94, 17.73, 14.85, 18.1]);
		const result = compareWithBaseline([current], [baseline]);
		expect(result.comparisons[0]?.pValue).toBeGreaterThan(0.05);
		expect(result.comparisons[0]?.verdict).toBe("inconclusive");
	});

	test("a malformed entry rejects the whole baseline instead of vanishing", () => {
		const raw = {
			schema: "benchkit-baseline/v2",
			generatedAt: "x",
			entries: [{ kind: "bench", file: "f", name: "u", samples: [null, "10"], p50Ms: 1 }],
		};
		expect(normalizeBaselineFile(raw)).toBeUndefined();
	});

	test("reads the current schema and rejects an outdated or foreign one", () => {
		expect(normalizeBaselineFile({ schema: "benchkit-baseline/v2", generatedAt: "x", entries: [] })).toEqual({
			schema: "benchkit-baseline/v2",
			generatedAt: "x",
			entries: [],
		});
		expect(normalizeBaselineFile({ schema: "benchkit-baseline/v1", generatedAt: "x", entries: [] })).toBeUndefined();
		expect(normalizeBaselineFile({ schema: "other", entries: [] })).toBeUndefined();
	});
});

describe("statistical properties", () => {
	test("the bootstrap interval is scale-invariant: a ratio does not care about units", () => {
		const current = [10, 12, 11, 13, 9, 14, 10, 12];
		const baseline = [9, 10, 11, 12, 8, 13, 9, 11];
		const plain = bootstrapMedianDeltaCi(current, baseline, "scale");
		const scaled = bootstrapMedianDeltaCi(
			current.map((value) => value * 1000),
			baseline.map((value) => value * 1000),
			"scale",
		);
		expect(scaled.lowPercent).toBeCloseTo(plain.lowPercent, 6);
		expect(scaled.highPercent).toBeCloseTo(plain.highPercent, 6);
	});

	test("the interval is ordered and excludes zero for a clear shift", () => {
		const ci = bootstrapMedianDeltaCi([20, 21, 22, 23, 24, 25, 26, 27], [10, 11, 12, 13, 14, 15, 16, 17], "ordered");
		expect(ci.lowPercent).toBeLessThanOrEqual(ci.highPercent);
		expect(ci.lowPercent).toBeGreaterThan(0);
	});

	test("Mann–Whitney is antisymmetric under swapping the samples", () => {
		const a = [1, 2, 2, 3, 5, 8, 13, 21];
		const b = [2, 4, 4, 6, 7, 9, 12, 30];
		expect(mannWhitneyZ(a, b)).toBeCloseTo(-0.8432740427, 8);
		expect(mannWhitneyZ(b, a)).toBeCloseTo(0.8432740427, 8);
	});

	test("Mann–Whitney only depends on ranks (monotone transform invariance)", () => {
		const a = [1, 2, 2, 3, 5, 8, 13, 21];
		const b = [2, 4, 4, 6, 7, 9, 12, 30];
		expect(
			mannWhitneyZ(
				a.map((value) => value * 3 + 7),
				b.map((value) => value * 3 + 7),
			),
		).toBeCloseTo(-0.8432740427, 8);
	});
});

describe("compareTaskMetrics", () => {
	test("higher-is-better metric up → faster, down → slower", () => {
		const baseline = taskEntry("http", "http: scenarios", { "req/s": metric(1000, true) });
		expect(
			compareTaskMetrics(taskEntry("http", "http: scenarios", { "req/s": metric(1300, true) }), baseline).comparisons[0]?.verdict,
		).toBe("faster");
		expect(compareTaskMetrics(taskEntry("http", "http: scenarios", { "req/s": metric(700, true) }), baseline).comparisons[0]?.verdict).toBe(
			"slower",
		);
	});

	test("lower-is-better metric down → faster, up → slower", () => {
		const baseline = taskEntry("http", "http: scenarios", { "p95 ms": metric(10, false) });
		expect(compareTaskMetrics(taskEntry("http", "http: scenarios", { "p95 ms": metric(7, false) }), baseline).comparisons[0]?.verdict).toBe(
			"faster",
		);
		expect(
			compareTaskMetrics(taskEntry("http", "http: scenarios", { "p95 ms": metric(14, false) }), baseline).comparisons[0]?.verdict,
		).toBe("slower");
	});

	test("a tiny delta from one number per side is inconclusive, not equivalent", () => {
		const baseline = taskEntry("http", "http: scenarios", { "req/s": metric(1000, true) });
		expect(
			compareTaskMetrics(taskEntry("http", "http: scenarios", { "req/s": metric(1020, true) }), baseline).comparisons[0]?.verdict,
		).toBe("inconclusive");
	});

	test("a metric missing from the baseline counts as missing", () => {
		const baseline = taskEntry("http", "http: scenarios", { "req/s": metric(1000, true) });
		const result = compareTaskMetrics(taskEntry("http", "http: scenarios", { "new req/s": metric(1, true) }), baseline);
		expect(result.comparisons).toHaveLength(0);
		expect(result.missingInBaseline).toBe(1);
	});

	test("a zero baseline metric registers a change instead of unchanged", () => {
		const baseline = taskEntry("http", "http: load", { "errors %": metric(0, false) });
		const result = compareTaskMetrics(taskEntry("http", "http: load", { "errors %": metric(5, false) }), baseline);
		expect(result.comparisons[0]?.deltaPercent).not.toBe(0);
		expect(result.comparisons[0]?.verdict).toBe("slower");
	});

	test("the magnitude comes from the samples, not a stale value", () => {
		const baseline = taskEntry("http", "http: load", { "req/s": { value: 100, higherIsBetter: true, samples: [100, 101] } });
		const current = taskEntry("http", "http: load", { "req/s": { value: 119, higherIsBetter: true, samples: [130, 140] } });
		expect(compareTaskMetrics(current, baseline).comparisons[0]?.verdict).toBe("faster");
	});
});
