import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { aggregateAbRounds, renderAbReport, type RoundBaseline, runAb } from "./ab.runner";
import type { BaselineEntry } from "./baseline.utils";
import type { EnvironmentFingerprint } from "./environment.utils";
import { metric } from "./metrics.utils";

const environment: EnvironmentFingerprint = {
	platform: "linux",
	arch: "x64",
	kernelRelease: "6.10.0",
	cpuModel: "bench cpu",
	cpuCount: 8,
	totalMemoryBytes: 16 * 1024 ** 3,
	bunVersion: "1.5.0",
	loadAverage: [0, 0, 0],
};

function benchRound(side: string, round: number, samples: number[]): RoundBaseline {
	const entry: BaselineEntry = { kind: "bench", file: "db", name: "browse", samples, p50Ms: samples[0] ?? 0 };

	return { suite: "db", side, round, entries: [entry] };
}

function taskRound(side: string, round: number, reqPerSecond: number): RoundBaseline {
	const entry: BaselineEntry = { kind: "task", file: "http", name: "http: scenarios", metrics: { "req/s": metric(reqPerSecond, true) } };

	return { suite: "http", side, round, entries: [entry] };
}

describe("aggregateAbRounds", () => {
	test("collapses each side to its median and declares a clear slowdown", () => {
		const report = aggregateAbRounds({
			sides: ["old", "new"],
			rounds: 3,
			environment,
			baselines: [
				benchRound("old", 1, [10]),
				benchRound("old", 2, [10.2]),
				benchRound("old", 3, [9.8]),
				benchRound("new", 1, [12]),
				benchRound("new", 2, [12.2]),
				benchRound("new", 3, [11.8]),
			],
		});
		expect(report.units).toHaveLength(1);
		expect(report.units[0]?.sideMedians).toEqual({ old: 10, new: 12 });
		expect(report.units[0]?.deltaPercent).toBeCloseTo(20, 1);
		expect(report.units[0]?.ciLowPercent).toBeGreaterThan(0);
		expect(report.units[0]?.verdict).toBe("slower");
	});

	test("a higher-is-better task metric moving up is faster", () => {
		const report = aggregateAbRounds({
			sides: ["old", "new"],
			rounds: 3,
			environment,
			baselines: [
				taskRound("old", 1, 1000),
				taskRound("old", 2, 1020),
				taskRound("old", 3, 980),
				taskRound("new", 1, 1500),
				taskRound("new", 2, 1520),
				taskRound("new", 3, 1480),
			],
		});
		expect(report.units[0]?.verdict).toBe("faster");
		expect(report.units[0]?.kind).toBe("task");
	});

	test("a small task delta is equivalent, not a win", () => {
		const report = aggregateAbRounds({
			sides: ["old", "new"],
			rounds: 3,
			environment,
			baselines: [
				taskRound("old", 1, 1000),
				taskRound("old", 2, 1000),
				taskRound("old", 3, 1000),
				taskRound("new", 1, 1050),
				taskRound("new", 2, 1050),
				taskRound("new", 3, 1050),
			],
		});
		expect(report.units[0]?.verdict).toBe("equivalent");
	});

	test("a unit present on one side only is counted, not compared", () => {
		const report = aggregateAbRounds({
			sides: ["old", "new"],
			rounds: 3,
			environment,
			baselines: [benchRound("old", 1, [10]), benchRound("old", 2, [10]), benchRound("old", 3, [10])],
		});
		expect(report.units).toHaveLength(0);
		expect(report.missing.onlyInA).toBe(1);
		expect(report.missing.onlyInB).toBe(0);
	});

	test("runAb interleaves both sides and aggregates their baselines end to end", async () => {
		const root = mkdtempSync(join(tmpdir(), "benchkit-ab-"));
		try {
			const child = [
				"(async () => {",
				"const [outPath, ms] = process.argv.slice(-2);",
				'await Bun.write(outPath, JSON.stringify({ schema: "benchkit-baseline/v2", generatedAt: new Date().toISOString(), entries: [{ kind: "bench", file: "probe", name: "unit", samples: [1,2,3,4,5,6,7,8], p50Ms: Number(ms) }] }));',
				"})();",
			].join("\n");
			const report = await runAb({
				sides: [
					{ name: "a", cwd: root },
					{ name: "b", cwd: root },
				],
				suites: ["probe"],
				rounds: 2,
				command: ({ outPath, side }) => [process.execPath, "-e", child, outPath, side.name === "a" ? "10" : "12"],
				resultsDir: join(root, "ab"),
			});
			expect(report.failedSuites).toEqual([]);
			expect(report.units).toHaveLength(1);
			expect(report.units[0]?.rounds).toBe(2);
			expect(report.units[0]?.deltaPercent).toBeCloseTo(20, 5);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("renders a Markdown table with both medians and the verdict", () => {
		const report = aggregateAbRounds({
			sides: ["old", "new"],
			rounds: 2,
			environment,
			baselines: [benchRound("old", 1, [10]), benchRound("old", 2, [10]), benchRound("new", 1, [12]), benchRound("new", 2, [12])],
		});
		const markdown = renderAbReport(report);
		expect(markdown).toContain("| db | browse |");
		expect(markdown).toContain("slower");
		expect(markdown).toContain("A/B: old (A) vs new (B)");
	});
});
