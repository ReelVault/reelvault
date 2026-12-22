import { mkdir, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { type BaselineEntry, type BaselineFile, normalizeBaselineFile, relativeDeltaPercent, type Verdict } from "./baseline.utils";
import { collectEnvironment, describeEnvironment, type EnvironmentFingerprint } from "./environment.utils";
import { percentile } from "./latency.utils";
import { printTable } from "./report.utils";

/** One code line under comparison: a directory holding its own checkout and benchmark command. */
export interface AbSide {
	name: string;
	cwd: string;
}

export interface AbRunContext {
	suite: string;
	side: AbSide;
	round: number;
	/** Where the child must write its baseline JSON (the project's command passes this to `--save-baseline`). */
	outPath: string;
}

export interface AbOptions {
	sides: readonly [AbSide, AbSide];
	suites: readonly string[];
	/** How many times each side runs each suite; odd counts keep the order balanced. */
	rounds: number;
	/** Builds the argv that runs one suite on one side; the child writes a baseline JSON to `context.outPath`. */
	command: (context: AbRunContext) => string[];
	/** Where the reports and per-round baselines go (default `benchmark-results/ab`). */
	resultsDir?: string;
	/** Practical threshold for micro units, percent (default 3). */
	minDeltaPercent?: number;
	/** Practical threshold for task metrics, percent (default 20, the measured cross-run drift). */
	taskMinDeltaPercent?: number;
}

export interface AbUnitResult {
	file: string;
	name: string;
	kind: "bench" | "task";
	/** Median of each side's per-round values, in the entry's own unit (ms or metric value). */
	sideMedians: Record<string, number>;
	/** Side B relative to side A, percent (negative = B faster for latencies, see `higherIsBetter`). */
	deltaPercent: number;
	ciLowPercent: number;
	ciHighPercent: number;
	higherIsBetter: boolean;
	verdict: Verdict;
	rounds: number;
}

export interface AbReport {
	generatedAt: string;
	environment: EnvironmentFingerprint;
	sides: [string, string];
	rounds: number;
	units: AbUnitResult[];
	/** Suites whose child command failed on at least one side/round. */
	failedSuites: string[];
	missing: { onlyInA: number; onlyInB: number };
	/** Methodology caveats of this report (too few rounds, unbalanced sides, ...). */
	warnings: string[];
	reportPath?: string;
}

/** One saved baseline per suite, side and round. */
export interface RoundBaseline {
	suite: string;
	side: string;
	round: number;
	entries: BaselineEntry[];
}

function medianOf(values: readonly number[]): number {
	return percentile(values, 50);
}

/** Two-sided 95% t critical values by degrees of freedom; 2.0 beyond the table (conservative). */
const T95: readonly number[] = [
	12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.16, 2.145, 2.131, 2.12, 2.11, 2.101, 2.093, 2.086,
];

function tCritical95(degreesOfFreedom: number): number {
	return T95[degreesOfFreedom - 1] ?? 2;
}

/**
 * Mean and 95% t interval of the paired per-round deltas. A t interval (not
 * the percentile bootstrap) is deliberate: with 3-10 rounds the bootstrap has
 * no coverage in the tail and manufactures winners out of three agreeing runs.
 */
function pairedInterval(deltas: readonly number[]): { mean: number; low: number; high: number } {
	const count = deltas.length;
	const mean = deltas.reduce((total, value) => total + value, 0) / Math.max(count, 1);
	if (count < 2) return { mean, low: 0, high: 0 };
	const variance = deltas.reduce((total, value) => total + (value - mean) ** 2, 0) / (count - 1);
	const halfWidth = tCritical95(count - 1) * Math.sqrt(variance / count);

	return { mean, low: mean - halfWidth, high: mean + halfWidth };
}

/** Flattens an entry to comparable rows: one per bench unit, one per task metric. */
function rowsOf(entry: BaselineEntry): Array<{ name: string; kind: "bench" | "task"; value: number; higherIsBetter: boolean }> {
	if (entry.kind === "bench") return [{ name: entry.name, kind: "bench", value: entry.p50Ms, higherIsBetter: false }];
	if (entry.kind === "compare") {
		return Object.entries(entry.variants).map(([name, samples]) => ({
			name: `${entry.name} ${name}`,
			kind: "bench" as const,
			value: medianOf(samples),
			higherIsBetter: false,
		}));
	}

	return Object.entries(entry.metrics).map(([name, metric]) => ({
		name,
		kind: "task" as const,
		value: metric.value,
		higherIsBetter: metric.higherIsBetter,
	}));
}

function verdictOf(deltaPercent: number, higherIsBetter: boolean, minDeltaPercent: number, ciLow: number, ciHigh: number): Verdict {
	if (ciLow > -minDeltaPercent && ciHigh < minDeltaPercent) return "equivalent";
	if (Math.abs(deltaPercent) >= minDeltaPercent && (ciLow > 0 || ciHigh < 0)) {
		const improved = higherIsBetter ? deltaPercent > 0 : deltaPercent < 0;

		return improved ? "faster" : "slower";
	}

	return "inconclusive";
}

/**
 * Aggregates per-round baselines into one A/B report: each side's per-round
 * values collapse to a median, the delta is B vs A, and the confidence interval
 * is a bootstrap over the rounds (deterministic per unit key).
 */
export function aggregateAbRounds(input: {
	sides: readonly [string, string];
	rounds: number;
	baselines: readonly RoundBaseline[];
	minDeltaPercent?: number;
	taskMinDeltaPercent?: number;
	environment: EnvironmentFingerprint;
	failedSuites?: readonly string[];
}): AbReport {
	const { sides, rounds, baselines, environment } = input;
	const [sideA, sideB] = sides;
	// Values are keyed by round so the two sides can be paired; unpaired rounds are not compared.
	const values = new Map<string, { kind: "bench" | "task"; higherIsBetter: boolean; perSide: Map<string, Map<number, number[]>> }>();

	for (const baseline of baselines) {
		for (const entry of baseline.entries) {
			for (const row of rowsOf(entry)) {
				const key = `${entry.file}/${row.name}`;
				const slot = values.get(key) ?? {
					kind: row.kind,
					higherIsBetter: row.higherIsBetter,
					perSide: new Map<string, Map<number, number[]>>(),
				};
				const roundsOfSide = slot.perSide.get(baseline.side) ?? new Map<number, number[]>();
				const list = roundsOfSide.get(baseline.round) ?? [];
				list.push(row.value);
				roundsOfSide.set(baseline.round, list);
				slot.perSide.set(baseline.side, roundsOfSide);
				values.set(key, slot);
			}
		}
	}

	const units: AbUnitResult[] = [];
	let onlyInA = 0;
	let onlyInB = 0;
	let lowestPairedRounds = Number.POSITIVE_INFINITY;
	for (const [key, slot] of values) {
		const [file, ...nameParts] = key.split("/");
		const name = nameParts.join("/");
		const aRounds = slot.perSide.get(sideA) ?? new Map<number, number[]>();
		const bRounds = slot.perSide.get(sideB) ?? new Map<number, number[]>();
		const aSamples = [...aRounds.values()].flat();
		const bSamples = [...bRounds.values()].flat();
		if (aSamples.length === 0 || bSamples.length === 0) {
			if (aSamples.length > 0) onlyInA++;
			else onlyInB++;
			continue;
		}

		// Paired per-round deltas: the same time window on both sides, so drift cancels.
		const pairedDeltas: number[] = [];
		for (const [round, aValues] of aRounds) {
			const bValues = bRounds.get(round);
			if (!bValues) continue;
			pairedDeltas.push(relativeDeltaPercent(medianOf(bValues), medianOf(aValues)));
		}
		lowestPairedRounds = Math.min(lowestPairedRounds, pairedDeltas.length);
		const interval = pairedInterval(pairedDeltas);
		const minDeltaPercent = slot.kind === "bench" ? (input.minDeltaPercent ?? 3) : (input.taskMinDeltaPercent ?? 20);
		let verdict: Verdict = "inconclusive";
		if (pairedDeltas.length >= 2) verdict = verdictOf(interval.mean, slot.higherIsBetter, minDeltaPercent, interval.low, interval.high);
		units.push({
			file: file ?? "",
			name,
			kind: slot.kind,
			sideMedians: { [sideA]: medianOf(aSamples), [sideB]: medianOf(bSamples) },
			deltaPercent: interval.mean,
			ciLowPercent: interval.low,
			ciHighPercent: interval.high,
			higherIsBetter: slot.higherIsBetter,
			verdict,
			rounds: pairedDeltas.length,
		});
	}

	units.sort((left, right) => left.file.localeCompare(right.file) || left.name.localeCompare(right.name));

	const warnings: string[] = [];
	if (Number.isFinite(lowestPairedRounds) && lowestPairedRounds < 5) {
		warnings.push(
			`${lowestPairedRounds} paired rounds: below 5 the t interval has little power and small changes will read as inconclusive`,
		);
	}
	if ((input.failedSuites ?? []).length > 0)
		warnings.push("some suites failed on at least one side/round: the report aggregates partial data");

	return {
		generatedAt: new Date().toISOString(),
		environment,
		sides: [sideA, sideB],
		rounds,
		units,
		failedSuites: [...(input.failedSuites ?? [])],
		missing: { onlyInA, onlyInB },
		warnings,
	};
}

/** Markdown rendering of an A/B report. */
export function renderAbReport(report: AbReport): string {
	const lines: string[] = [];
	const [sideA, sideB] = report.sides;
	const counts: Record<Verdict, number> = { faster: 0, slower: 0, equivalent: 0, inconclusive: 0 };
	for (const unit of report.units) counts[unit.verdict]++;

	lines.push(`# A/B: ${sideA} (A) vs ${sideB} (B)`, "");
	lines.push(`- Environment: ${describeEnvironment(report.environment)}`);
	lines.push(`- Rounds per side: ${report.rounds}, alternating order`);
	lines.push(
		`- Verdicts for B: **${counts.faster} faster, ${counts.slower} slower, ${counts.equivalent} equivalent, ${counts.inconclusive} inconclusive**`,
	);
	lines.push(`- Units only in A: ${report.missing.onlyInA}; only in B: ${report.missing.onlyInB}`);
	if (report.failedSuites.length > 0) lines.push(`- Failed suites: ${report.failedSuites.join(", ")}`);
	for (const warning of report.warnings) lines.push(`- Warning: ${warning}`);
	lines.push("", `| suite | unit | ${sideA} | ${sideB} | Δ | 95% CI | verdict |`, "| --- | --- | ---: | ---: | ---: | ---: | --- |");
	for (const unit of report.units) {
		const a = unit.sideMedians[sideA] ?? 0;
		const b = unit.sideMedians[sideB] ?? 0;
		const ci = `${unit.ciLowPercent >= 0 ? "+" : ""}${unit.ciLowPercent.toFixed(1)}, ${unit.ciHighPercent >= 0 ? "+" : ""}${unit.ciHighPercent.toFixed(1)}%`;
		lines.push(
			`| ${unit.file} | ${unit.name} | ${a.toFixed(4)} | ${b.toFixed(4)} | ${unit.deltaPercent >= 0 ? "+" : ""}${unit.deltaPercent.toFixed(1)}% | ${ci} | ${unit.verdict} |`,
		);
	}

	return `${lines.join("\n")}\n`;
}

/** Runs one child command and returns whether it exited zero. */
async function runChild(argv: string[], cwd: string, logPath: string): Promise<boolean> {
	const child = Bun.spawn({ cmd: argv, cwd, env: process.env, stdout: "pipe", stderr: "pipe" });
	const [stdout, stderr] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()]);
	await mkdir(join(logPath, ".."), { recursive: true });
	await writeFile(logPath, `${stdout}${stderr}`);
	const exitCode = await child.exited;

	return exitCode === 0;
}

async function readBaseline(path: string): Promise<BaselineFile | undefined> {
	try {
		const raw: unknown = JSON.parse(await Bun.file(path).text());

		return normalizeBaselineFile(raw);
	} catch {
		return undefined;
	}
}

/**
 * Cross-version interleaved A/B: for every round and suite the two sides run
 * one after the other in alternating order, then the saved baselines aggregate
 * into one report. Drift (JIT, thermal, GC, background load) hits both sides
 * alike because they share each time window.
 */
export async function runAb(options: AbOptions): Promise<AbReport> {
	const resultsDir = options.resultsDir ?? "benchmark-results/ab";
	const environment = collectEnvironment();
	console.log(`[benchkit] A/B ${options.sides[0].name} vs ${options.sides[1].name} - ${describeEnvironment(environment)}`);
	const baselines: RoundBaseline[] = [];
	const failedSuites: string[] = [];

	for (let round = 1; round <= options.rounds; round++) {
		// Odd rounds go A→B, even rounds B→A: neither side always runs first.
		const order = round % 2 === 1 ? [options.sides[0], options.sides[1]] : [options.sides[1], options.sides[0]];
		for (const suite of options.suites) {
			for (const side of order) {
				const outPath = join(resultsDir, suite, `${side.name}-r${round}.json`);
				// A rerun must not merge last run's entries through the baseline merge.
				await rm(outPath, { force: true });
				const ok = await runChild(
					options.command({ suite, side, round, outPath }),
					side.cwd,
					join(resultsDir, suite, `${side.name}-r${round}.log`),
				);
				if (!ok && !failedSuites.includes(suite)) failedSuites.push(suite);
				const baseline = await readBaseline(outPath);
				if (baseline) baselines.push({ suite, side: side.name, round, entries: baseline.entries });
				console.log(`[benchkit] round ${round}/${options.rounds} ${suite} on ${side.name}: ${ok ? "ok" : "FAILED"}`);
			}
		}
	}

	const report = aggregateAbRounds({
		sides: [options.sides[0].name, options.sides[1].name],
		rounds: options.rounds,
		baselines,
		environment,
		failedSuites,
		...(options.minDeltaPercent === undefined ? {} : { minDeltaPercent: options.minDeltaPercent }),
		...(options.taskMinDeltaPercent === undefined ? {} : { taskMinDeltaPercent: options.taskMinDeltaPercent }),
	});
	await mkdir(resultsDir, { recursive: true });
	const reportPath = join(resultsDir, "ab-report.md");
	const jsonPath = join(resultsDir, "ab-report.json");
	await writeFile(reportPath, renderAbReport(report));
	await writeFile(jsonPath, `${JSON.stringify(report, null, "\t")}\n`);
	printAbSummary(report);
	console.log(`\n[benchkit] A/B report written to ${reportPath} (JSON: ${jsonPath})`);

	return { ...report, reportPath };
}

function printAbSummary(report: AbReport): void {
	const counts: Record<Verdict, number> = { faster: 0, slower: 0, equivalent: 0, inconclusive: 0 };
	for (const unit of report.units) counts[unit.verdict]++;
	printTable(
		`A/B verdicts for ${report.sides[1]} vs ${report.sides[0]}`,
		["verdict", "units"],
		[
			["faster", String(counts.faster)],
			["slower", String(counts.slower)],
			["equivalent", String(counts.equivalent)],
			["inconclusive", String(counts.inconclusive)],
		],
	);
}
