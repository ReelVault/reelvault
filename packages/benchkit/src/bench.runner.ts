import { readFileSync } from "node:fs";
import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, dirname } from "node:path";

import { gc } from "bun";

import { printUsage } from "./args.parser";
import {
	type BaselineComparison,
	type BaselineEntry,
	type BaselineFile,
	type BenchBaselineEntry,
	type CompareBaselineEntry,
	compareWithBaseline,
	normalizeBaselineFile,
	type TaskBaselineEntry,
	type Verdict,
} from "./baseline.utils";
import {
	type BenchUnit,
	cleanupFixtures,
	collectUnits,
	type CompareUnit,
	markCollection,
	type TaskUnit,
	type Unit,
} from "./bench.registry";
import { type CompareVariantResult, compareVariants, printAbResult } from "./compare.utils";
import { collectEnvironment, describeEnvironment, type EnvironmentFingerprint, environmentMismatches } from "./environment.utils";
import { collectGitInfo, describeGit, type GitInfo } from "./git.utils";
import { type HistorySummary, parseHistoryLines, summarizeHistory } from "./history.utils";
import { type LatencyStats, percentile, summarizeLatencies } from "./latency.utils";
import { metricsOf, type TaskMetrics } from "./metrics.utils";
import { measure, measureAsync, type MicroBenchmarkResult, printMicroResults } from "./micro.utils";
import { fmtMs, printTable } from "./report.utils";
import { BENCHKIT_VERSION } from "./version.constants";

export interface RunnerJson {
	schema: "benchkit/v1";
	generatedAt: string;
	/** Host facts of the run; a baseline from a different one is refused. */
	environment: EnvironmentFingerprint;
	/** Checkout of the run, when it is a git repository. */
	git?: GitInfo;
	files: Array<{ file: string; description: string; results: UnitJson[] }>;
	/**
	 * Baseline comparison evidence for `--compare-baseline`: every comparison
	 * with its delta, CI, raw and adjusted p-value, not just the verdict mirrored
	 * onto the matching unit.
	 */
	comparison?:
		| {
				baseline: string;
				missingInBaseline: number;
				missingInCurrent: number;
				units: BaselineComparison[];
		  }
		| undefined;
}

type UnitJson = BenchJson | CompareJson | TaskJson;

interface BenchJson {
	kind: "bench";
	name: string;
	group?: string | undefined;
	stats: LatencyStats;
	rows?: number;
	verdict?: Verdict | undefined;
}

interface CompareJson {
	kind: "compare";
	name: string;
	winner: string;
	equalOk: boolean;
	variants: CompareVariantResult[];
}

interface TaskJson {
	kind: "task";
	name: string;
	ok: boolean;
	data?: unknown;
}

/** One suite file: its stem (`http` for `http.bench.ts`), path and `meta.description`. */
export interface SuiteFile {
	stem: string;
	path: string;
	description: string;
	/** `meta.optIn`: kept out of an `all` run (external data/servers, one-off decision), still runnable by name. */
	optIn: boolean;
	/** `meta.audit`: a deterministic or exploratory check that prints evidence instead of guarding a baseline. */
	audit: boolean;
}

export interface DiscoveryOptions {
	/** Absolute paths of the *.bench.ts files (the caller globs them). */
	files: readonly string[];
	/** Command name for the usage line (e.g. "benchmark"). */
	command: string;
	/** Usage lines for the project's own flags. */
	extraUsage?: string | undefined;
	/** Suites to run, in order; `all` runs every file. Empty prints the usage. */
	targets: readonly string[];
	help?: boolean | undefined;
	/** Help came from a parse error (unknown flag): usage prints with a failing exit code. */
	helpError?: boolean | undefined;
	/** Unit-name regex filter (`--only`); only matching units run. */
	only?: string | undefined;
	/** Write raw bench samples as a baseline (`--save-baseline[=path]`). */
	saveBaseline?: string | undefined;
	/** Compare against a saved baseline and print verdicts (`--compare-baseline[=path]`). */
	compareBaseline?: string | undefined;
	jsonPath?: string | undefined;
	markdownPath?: string | undefined;
	historyPath?: string | undefined;
	strict?: boolean | undefined;
	/** Compare even when the baseline was recorded on a different host/Bun version (`--allow-environment-mismatch`). */
	allowEnvironmentMismatch?: boolean | undefined;
}

const STEM_SUFFIX_REGEX = /\.bench\.ts$/;
/** The `description: "..."` of a suite's `meta` export, read from the source so listing imports nothing. */
const DESCRIPTION_REGEX = /description:\s*"((?:[^"\\]|\\.)*)"/;
/** `optIn: true` in the suite's `meta` export. */
const OPT_IN_REGEX = /optIn:\s*true/;
/** `audit: true` in the suite's `meta` export. */
const AUDIT_REGEX = /audit:\s*true/;

/** Suite stem from a bench file path (`.../http.bench.ts` → `http`). */
function stemOf(file: string): string {
	return basename(file).replace(STEM_SUFFIX_REGEX, "");
}

function suiteFile(path: string): SuiteFile {
	const source = readFileSync(path, "utf8");
	const description = DESCRIPTION_REGEX.exec(source)?.[1] ?? "";

	return { stem: stemOf(path), path, description, optIn: OPT_IN_REGEX.test(source), audit: AUDIT_REGEX.test(source) };
}

/** Compiles the `--only` unit-name filter; case-insensitive, undefined = no filter. */
export function compileOnlyFilter(pattern: string | undefined): RegExp | undefined {
	if (pattern === undefined || pattern.length === 0) return undefined;

	return new RegExp(pattern, "i");
}

/**
 * The suites the targets name, in the order given and without repeats; `all` expands to every
 * non-opt-in suite. Returns the unknown names when there are any.
 */
export function selectSuites(suites: readonly SuiteFile[], targets: readonly string[]): { selected: SuiteFile[]; unknown: string[] } {
	const selected: SuiteFile[] = [];
	const unknown: string[] = [];
	for (const target of targets) {
		const matches = target === "all" ? suites.filter((suite) => !suite.optIn) : suites.filter((suite) => suite.stem === target);
		if (matches.length === 0) unknown.push(target);
		for (const suite of matches) {
			if (!selected.includes(suite)) selected.push(suite);
		}
	}

	return { selected, unknown };
}

function printRunnerUsage(options: DiscoveryOptions, suites: readonly SuiteFile[]): void {
	const width = Math.max(...suites.map((suite) => suite.stem.length), 3);
	const lines = suites.map(
		(suite) =>
			`  ${suite.stem.padEnd(width)}  ${suite.description}${suite.optIn ? " [opt-in: skipped by all]" : ""}${suite.audit ? " [audit]" : ""}`,
	);
	printUsage(
		options.command,
		`${options.extraUsage ? `\n${options.extraUsage}` : ""}\n\nSuites:\n${lines.join("\n")}\n  ${"all".padEnd(width)}  every suite above except the opt-in ones, in order\n`,
	);
}

function isThenable(value: unknown): value is PromiseLike<unknown> {
	return (
		(typeof value === "object" || typeof value === "function") && value !== null && "then" in value && typeof value.then === "function"
	);
}

/** Narrows a task body's return value into ok + optional serializable data. */
function asTaskOutcome(value: unknown): { ok: boolean; data?: unknown } {
	if (typeof value === "object" && value !== null && "ok" in value && typeof value.ok === "boolean") {
		return "data" in value ? { ok: value.ok, data: value.data } : { ok: value.ok };
	}

	return { ok: true };
}

/**
 * Executes units in registration order. Bench units buffer per group and
 * flush as one table; compare units and tasks print as they run. Returns the
 * number of units that reported a failure.
 */
async function executeUnits(units: readonly Unit[], json: UnitJson[], baselineOut: BaselineEntry[], fileStem: string): Promise<number> {
	let failures = 0;
	let pendingGroup = "";
	let pending: MicroBenchmarkResult[] = [];
	const flush = (): void => {
		if (pending.length === 0) return;

		printMicroResults(pending, pendingGroup || undefined);
		pending = [];
	};

	for (const unit of units) {
		if (unit.kind !== "bench" || unit.group !== pendingGroup) flush();

		// One broken unit is a failure to report, not a reason to lose the whole run.
		try {
			switch (unit.kind) {
				case "bench":
					// A full GC before each unit keeps one unit's garbage out of the next
					// one's samples; units in one process otherwise share heap state.
					gc(true);
					pendingGroup = unit.group;
					pending.push(await runBenchUnit(unit, json, baselineOut, fileStem));
					break;
				case "compare":
					if (!runCompareUnit(unit, json, baselineOut, fileStem)) failures++;
					break;
				case "task":
					if (!(await runTaskUnit(unit, json, baselineOut, fileStem))) failures++;
					break;
				default:
					break;
			}
		} catch (error) {
			failures++;
			console.error(`\n[benchkit] ${unit.kind} "${unit.name}" failed:`, error);
			// Stop this suite, not the run: a failed unit can leave a transaction or a
			// patched global behind, and the next unit would report the wreckage as
			// its own failure. Other suites still run and the artifacts are written.
			break;
		}
	}

	flush();

	return failures;
}

async function runBenchUnit(
	unit: BenchUnit,
	json: UnitJson[],
	baselineOut: BaselineEntry[],
	fileStem: string,
): Promise<MicroBenchmarkResult> {
	// The first call tells a sync unit from an async one and yields the row count of a query.
	let produced = unit.fn({ iteration: 0 });
	const isAsync = isThenable(produced);
	if (isAsync) produced = await produced;

	const measured = isAsync
		? await measureAsync(unit.name, (iteration) => Promise.resolve(unit.fn({ iteration })), unit.options)
		: measure(unit.name, (iteration) => unit.fn({ iteration }), unit.options);
	const entry: MicroBenchmarkResult = Array.isArray(produced) ? { ...measured, rows: produced.length } : measured;
	const stats = summarizeLatencies(entry.timesMs);
	json.push({
		kind: "bench",
		name: entry.name,
		...(unit.group.length > 0 ? { group: unit.group } : {}),
		stats,
		...(entry.rows === undefined ? {} : { rows: entry.rows }),
	});
	// A diagnostic unit stays out of the baseline: a verdict needs 8 samples and
	// saving fewer would only ever report "noisy".
	if (unit.options.baseline !== false)
		baselineOut.push({ kind: "bench", file: fileStem, name: entry.name, samples: entry.timesMs, p50Ms: stats.p50Ms });

	return entry;
}

/** Returns whether the A/B comparison passed its equality check. */
function runCompareUnit(unit: CompareUnit, json: UnitJson[], baselineOut: BaselineEntry[], fileStem: string): boolean {
	const outcome = compareVariants(unit.name, unit.variants, { ...unit.options, equal: unit.equal });
	printAbResult(outcome);
	json.push({ kind: "compare", name: unit.name, winner: outcome.winner, equalOk: outcome.equalOk, variants: outcome.variants });
	const variants: Record<string, number[]> = {};
	for (const variant of outcome.variants) {
		if (variant.samplesNs) variants[variant.name] = variant.samplesNs;
	}
	baselineOut.push({ kind: "compare", file: fileStem, name: unit.name, equalOk: outcome.equalOk, variants });

	return outcome.equalOk;
}

/** Returns whether the task reported success. */
async function runTaskUnit(unit: TaskUnit, json: UnitJson[], baselineOut: BaselineEntry[], fileStem: string): Promise<boolean> {
	const outcome = asTaskOutcome(await unit.fn());
	json.push({ kind: "task", name: unit.name, ok: outcome.ok, ...(outcome.data === undefined ? {} : { data: outcome.data }) });

	// A task that returns `data.metrics` opts into baseline comparison; a failed
	// task's numbers describe a broken run, not a measurement, so they are kept
	// out of the baseline.
	const metrics = outcome.ok ? metricsOf(outcome.data) : undefined;
	if (metrics) baselineOut.push({ kind: "task", file: fileStem, name: unit.name, metrics });

	if (!outcome.ok) console.warn(`[benchkit] task "${unit.name}" reported failure`);

	return outcome.ok;
}

interface SuiteRun {
	json: RunnerJson["files"][number];
	baseline: BaselineEntry[];
	failures: number;
	units: number;
}

async function runSuite(suite: SuiteFile, onlyRe: RegExp | undefined): Promise<SuiteRun> {
	const mark = markCollection();
	await import(suite.path);
	const collected = collectUnits(mark);
	const units = onlyRe ? collected.filter((unit) => onlyRe.test(unit.name)) : collected;
	console.log(`[benchkit] running suite "${suite.stem}": ${suite.description}\n`);

	const json: RunnerJson["files"][number] = { file: basename(suite.path), description: suite.description, results: [] };
	const baseline: BaselineEntry[] = [];
	try {
		const failures = await executeUnits(units, json.results, baseline, suite.stem);

		return { json, baseline, failures, units: units.length };
	} finally {
		await cleanupFixtures();
		gc(true);
	}
}

/** Discovers, imports and runs the selected *.bench.ts files in order, gc-ing between them. */
export async function runDiscovery(options: DiscoveryOptions): Promise<void> {
	const suites = options.files.map((file) => suiteFile(file));
	if (options.help || options.targets.length === 0) {
		printRunnerUsage(options, suites);
		if (options.helpError) process.exitCode = 1;

		return;
	}

	const { selected, unknown } = selectSuites(suites, options.targets);
	if (unknown.length > 0) {
		console.error(`Unknown benchmark suite: ${unknown.map((name) => `"${name}"`).join(", ")}\n`);
		printRunnerUsage(options, suites);
		process.exitCode = 1;

		return;
	}

	let onlyRe: RegExp | undefined;
	try {
		onlyRe = compileOnlyFilter(options.only);
	} catch {
		console.error(`[benchkit] invalid --only regex: ${options.only ?? ""}`);
		process.exitCode = 1;

		return;
	}

	// The comparison baseline is read and validated before any suite runs:
	// a missing or malformed file must refuse the run, not waste it.
	const environment = collectEnvironment();
	const git = await collectGitInfo();
	console.log(`[benchkit] environment: ${describeEnvironment(environment)}`);
	if (git) console.log(`[benchkit] git: ${describeGit(git)}`);

	const { baseline: compareBaselineFile, refused } = await loadCompareBaselineOrRefuse(options.compareBaseline);
	if (refused) return;

	if (compareBaselineFile?.environment && !options.allowEnvironmentMismatch) {
		const mismatches = environmentMismatches(environment, compareBaselineFile.environment);
		if (mismatches.length > 0) {
			console.error(
				`[benchkit] refusing to compare against a baseline from another environment:\n  ${mismatches.join("\n  ")}\nPass --allow-environment-mismatch to compare anyway.`,
			);
			process.exitCode = 1;

			return;
		}
	}
	// The fingerprint records what moves absolute numbers even when it does not refuse the run.
	if (compareBaselineFile?.environment) {
		const saved = compareBaselineFile.environment;
		if (saved.cpuGovernor && environment.cpuGovernor && saved.cpuGovernor !== environment.cpuGovernor) {
			console.warn(`[benchkit] CPU governor changed since the baseline: ${saved.cpuGovernor} → ${environment.cpuGovernor}`);
		}
	}
	if (environment.loadAverage[0] > environment.cpuCount) {
		console.warn(
			`[benchkit] host load ${environment.loadAverage[0].toFixed(1)} exceeds ${environment.cpuCount} cores: verdicts may be inconclusive`,
		);
	}
	if (compareBaselineFile?.generatedAt) console.log(`[benchkit] baseline saved at ${compareBaselineFile.generatedAt}`);

	const artifact: RunnerJson = {
		schema: "benchkit/v1",
		generatedAt: new Date().toISOString(),
		environment,
		...(git === undefined ? {} : { git }),
		files: [],
	};
	const baselineEntries: BaselineEntry[] = [];
	let failures = 0;
	let matchedUnits = 0;
	try {
		for (const suite of selected) {
			const run = await runSuite(suite, onlyRe);
			artifact.files.push(run.json);
			baselineEntries.push(...run.baseline);
			failures += run.failures;
			matchedUnits += run.units;
		}
	} catch (error) {
		console.error("Benchmark failed:", error);
		process.exitCode = 1;

		return;
	}

	const { regressions, missingInBaseline, missingInCurrent } = applyLoadedBaseline(
		options,
		compareBaselineFile,
		baselineEntries,
		artifact,
		onlyRe,
	);

	if (options.saveBaseline) await saveBaseline(options.saveBaseline, baselineEntries, environment, git);

	if (options.jsonPath) {
		await mkdir(dirname(options.jsonPath), { recursive: true });
		await writeFile(options.jsonPath, `${JSON.stringify(artifact, null, "\t")}\n`);
		console.log(`\n[benchkit] JSON results written to ${options.jsonPath}`);
	}

	// History first: the Markdown report includes the trend the history computes.
	let historySummaries: HistorySummary[] | undefined;
	if (options.historyPath) {
		await mkdir(dirname(options.historyPath), { recursive: true });
		let previous = "";
		try {
			previous = await readFile(options.historyPath, "utf8");
		} catch {
			previous = "";
		}
		const currentLines = historyLines(artifact).map((line) => JSON.stringify(line));
		await appendFile(options.historyPath, `${currentLines.join("\n")}\n`);
		historySummaries = summarizeHistory([...parseHistoryLines(previous.split("\n")), ...parseHistoryLines(currentLines)]);
		printHistorySummary(historySummaries);
		console.log(`[benchkit] history appended to ${options.historyPath}`);
	}

	if (options.markdownPath) {
		await mkdir(dirname(options.markdownPath), { recursive: true });
		await writeFile(options.markdownPath, `${renderMarkdownReport(artifact, historySummaries)}\n`);
		console.log(`[benchkit] Markdown report written to ${options.markdownPath}`);
	}

	if (onlyRe && matchedUnits === 0) {
		console.error(`\n[benchkit] --only "${options.only ?? ""}" matched no units in ${selected.length} suite(s).`);
		process.exitCode = 1;
	}

	if (options.strict && failures > 0) {
		console.error(`\n[benchkit] strict mode: failing because ${failures} unit(s) reported failure.`);
		process.exitCode = 1;
	}

	if (options.strict && regressions > 0) {
		console.error(`\n[benchkit] strict mode: failing because ${regressions} unit(s) regressed vs baseline.`);
		process.exitCode = 1;
	}

	if (options.strict && (missingInBaseline > 0 || missingInCurrent > 0)) {
		console.error(
			`\n[benchkit] strict mode: failing because ${missingInBaseline} unit(s) have no baseline counterpart and ${missingInCurrent} baseline unit(s) did not run.`,
		);
		process.exitCode = 1;
	}
}

/** Merges new entries into an existing baseline at the same path (same environment) instead of dropping its other suites. */
async function mergeIntoExistingBaseline(
	path: string,
	entries: BaselineEntry[],
	environment: EnvironmentFingerprint,
): Promise<{ entries: BaselineEntry[]; merged: boolean }> {
	let existing: BaselineFile | undefined;
	try {
		existing = normalizeBaselineFile(JSON.parse(await readFile(path, "utf8")));
	} catch {
		existing = undefined;
	}
	if (!existing) return { entries, merged: false };
	if (existing.environment && environmentMismatches(environment, existing.environment).length > 0) {
		console.warn(`[benchkit] existing baseline at ${path} was recorded on another environment - replacing it`);

		return { entries, merged: false };
	}

	const byKey = new Map(existing.entries.map((entry) => [`${entry.file}/${entry.name}`, entry]));
	for (const entry of entries) byKey.set(`${entry.file}/${entry.name}`, entry);

	return { entries: [...byKey.values()], merged: true };
}

/**
 * Merges the per-run baselines of `--repeat` into one baseline. A bench unit
 * keeps the samples of the run closest to the run median and every run median;
 * a task metric keeps all run values as its `samples`, so the range verdict
 * applies.
 */
export function mergeRepeatBaselines(baselines: readonly BaselineFile[]): BaselineEntry[] {
	const byKey = new Map<string, BaselineEntry[]>();
	for (const baseline of baselines) {
		for (const entry of baseline.entries) {
			const key = `${entry.file}/${entry.name}`;
			const list = byKey.get(key) ?? [];
			list.push(entry);
			byKey.set(key, list);
		}
	}

	const merged: BaselineEntry[] = [];
	for (const entries of byKey.values()) {
		const [first] = entries;
		if (!first) continue;
		if (first.kind === "compare") {
			const compares = entries.filter((entry): entry is CompareBaselineEntry => entry.kind === "compare");
			const variants: Record<string, number[]> = {};
			for (const compare of compares) {
				for (const [name, samples] of Object.entries(compare.variants)) variants[name] = [...(variants[name] ?? []), ...samples];
			}
			merged.push({ ...first, equalOk: compares.every((entry) => entry.equalOk), variants });
			continue;
		}
		if (first.kind === "bench") {
			const benches = entries.filter((entry): entry is BenchBaselineEntry => entry.kind === "bench");
			const runMedians = benches.map((entry) => entry.p50Ms);
			const median = percentile(runMedians, 50);
			const representative = benches.toSorted((left, right) => Math.abs(left.p50Ms - median) - Math.abs(right.p50Ms - median))[0] ?? first;
			merged.push({ ...representative, runMedians });
			continue;
		}

		const tasks = entries.filter((entry): entry is TaskBaselineEntry => entry.kind === "task");
		const metrics: TaskMetrics = {};
		for (const task of tasks) {
			for (const [name, value] of Object.entries(task.metrics)) {
				const samples = [...(metrics[name]?.samples ?? []), value.value];
				metrics[name] = { value: percentile(samples, 50), higherIsBetter: value.higherIsBetter, samples };
			}
		}
		merged.push({ kind: "task", file: first.file, name: first.name, metrics });
	}

	return merged;
}

export async function saveBaseline(
	path: string,
	entries: BaselineEntry[],
	environment: EnvironmentFingerprint,
	git: GitInfo | undefined,
): Promise<void> {
	const merged = await mergeIntoExistingBaseline(path, entries, environment);
	const baselineFile: BaselineFile = {
		schema: "benchkit-baseline/v2",
		generatedAt: new Date().toISOString(),
		benchkitVersion: BENCHKIT_VERSION,
		...(git === undefined ? {} : { git }),
		environment,
		entries: merged.entries,
	};
	await mkdir(dirname(path), { recursive: true });
	await writeFile(path, `${JSON.stringify(baselineFile, null, "\t")}\n`);
	const benchCount = merged.entries.filter((entry) => entry.kind === "bench").length;
	const compareCount = merged.entries.filter((entry) => entry.kind === "compare").length;
	const taskCount = merged.entries.length - benchCount - compareCount;
	console.log(
		`\n[benchkit] baseline (${benchCount} bench units${compareCount > 0 ? `, ${compareCount} A/B comparisons` : ""}${taskCount > 0 ? `, ${taskCount} task metric sets` : ""}) ${merged.merged ? "merged" : "saved"} to ${path}`,
	);
}

async function readBaselineFile(path: string): Promise<BaselineFile> {
	const raw: unknown = JSON.parse(await readFile(path, "utf8"));
	const baseline = normalizeBaselineFile(raw);
	if (!baseline) throw new Error(`Invalid baseline file: ${path}`);

	return baseline;
}

/** Loads the comparison baseline, or refuses the run (exit code 1) when the file cannot be read or is malformed. */
async function loadCompareBaselineOrRefuse(path: string | undefined): Promise<{ baseline: BaselineFile | undefined; refused: boolean }> {
	try {
		return { baseline: await loadCompareBaseline(path), refused: false };
	} catch (error) {
		console.error(`[benchkit] cannot read comparison baseline ${path ?? ""}:`, error);
		process.exitCode = 1;

		return { baseline: undefined, refused: true };
	}
}

/** The comparison baseline for a run, or undefined when the run compares against none. A missing or malformed file rejects. */
export async function loadCompareBaseline(path: string | undefined): Promise<BaselineFile | undefined> {
	if (!path) return undefined;

	return await readBaselineFile(path);
}

/** Prints the comparison against the baseline loaded before the run and returns the counts strict mode acts on. */
function applyLoadedBaseline(
	options: DiscoveryOptions,
	compareBaselineFile: BaselineFile | undefined,
	baselineEntries: BaselineEntry[],
	artifact: RunnerJson,
	only: RegExp | undefined,
): { regressions: number; missingInBaseline: number; missingInCurrent: number } {
	if (!(options.compareBaseline && compareBaselineFile)) return { regressions: 0, missingInBaseline: 0, missingInCurrent: 0 };

	const { comparisons, missingInBaseline, missingInCurrent } = compareWithBaseline(baselineEntries, compareBaselineFile.entries, { only });
	const baselinePath = typeof options.compareBaseline === "string" ? options.compareBaseline : "";
	printBaselineComparison(comparisons, baselinePath, missingInBaseline, missingInCurrent);
	applyVerdicts(artifact, comparisons);
	artifact.comparison = { baseline: baselinePath, missingInBaseline, missingInCurrent, units: comparisons };

	return {
		regressions: comparisons.filter((comparison) => comparison.verdict === "slower").length,
		missingInBaseline,
		missingInCurrent,
	};
}

function confidenceCell(comparison: BaselineComparison): string {
	if (comparison.ciLowPercent === undefined || comparison.ciHighPercent === undefined) return "—";

	return `[${comparison.ciLowPercent >= 0 ? "+" : ""}${comparison.ciLowPercent.toFixed(1)}, ${comparison.ciHighPercent >= 0 ? "+" : ""}${comparison.ciHighPercent.toFixed(1)}]%`;
}

function printBaselineComparison(
	comparisons: readonly BaselineComparison[],
	path: string,
	missingInBaseline: number,
	missingInCurrent: number,
): void {
	printTable(
		`Baseline comparison vs ${path}`,
		["unit", "verdict", "delta p50", "95% CI", "MDE", "samples"],
		comparisons.map((comparison) => [
			`${comparison.file}: ${comparison.name}`,
			comparison.verdict,
			`${comparison.deltaPercent >= 0 ? "+" : ""}${comparison.deltaPercent.toFixed(1)}%`,
			confidenceCell(comparison),
			comparison.mdePercent === undefined ? "—" : `±${comparison.mdePercent.toFixed(1)}%`,
			String(comparison.samples),
		]),
	);
	const counts: Record<Verdict, number> = { faster: 0, slower: 0, equivalent: 0, inconclusive: 0 };
	for (const comparison of comparisons) counts[comparison.verdict]++;
	const missing = [
		missingInBaseline > 0 ? `${missingInBaseline} not in baseline` : "",
		missingInCurrent > 0 ? `${missingInCurrent} baseline units did not run` : "",
	]
		.filter(Boolean)
		.join(", ");
	console.log(
		`[benchkit] verdicts: ${counts.faster} faster, ${counts.slower} slower, ${counts.equivalent} equivalent, ${counts.inconclusive} inconclusive${missing ? `, ${missing}` : ""}`,
	);
}

function applyVerdicts(artifact: RunnerJson, comparisons: readonly BaselineComparison[]): void {
	const byKey = new Map(comparisons.map((comparison) => [`${comparison.file}/${comparison.name}`, comparison.verdict]));
	for (const file of artifact.files) {
		const stem = stemOf(file.file);
		for (const result of file.results) {
			if (result.kind !== "bench") continue;

			const verdict = byKey.get(`${stem}/${result.name}`);
			if (verdict) result.verdict = verdict;
		}
	}
}

function markdownCell(value: string): string {
	return value.replaceAll("|", String.raw`\|`);
}

function printHistorySummary(summaries: readonly HistorySummary[]): void {
	if (summaries.length === 0) return;
	printTable(
		"History (last entries per unit, most-moving first)",
		["unit", "runs", "first", "last", "median", "slope/run"],
		summaries
			.slice(0, 30)
			.map((summary) => [
				`${summary.file}: ${summary.name}${summary.metric ? ` ${summary.metric}` : ""}`,
				String(summary.runs),
				summary.first.toFixed(2),
				summary.last.toFixed(2),
				summary.median.toFixed(2),
				`${summary.slopePercent >= 0 ? "+" : ""}${summary.slopePercent.toFixed(2)}%`,
			]),
	);
}

/** Markdown report of one run: provenance, verdict summary, every unit and the history trend. */
export function renderMarkdownReport(artifact: RunnerJson, history?: readonly HistorySummary[]): string {
	const lines: string[] = [
		"# Benchmark report",
		"",
		`- Generated: ${artifact.generatedAt}`,
		`- Environment: ${describeEnvironment(artifact.environment)}`,
		`- Git: ${describeGit(artifact.git)}`,
	];

	if (artifact.comparison) {
		const counts: Record<Verdict, number> = { faster: 0, slower: 0, equivalent: 0, inconclusive: 0 };
		for (const unit of artifact.comparison.units) counts[unit.verdict]++;
		lines.push(
			`- Verdicts: **${counts.faster} faster, ${counts.slower} slower, ${counts.equivalent} equivalent, ${counts.inconclusive} inconclusive**`,
			`- Baseline: ${artifact.comparison.baseline} (missing: ${artifact.comparison.missingInBaseline} not in baseline, ${artifact.comparison.missingInCurrent} did not run)`,
			"",
			"## Baseline comparison",
			"",
			"| unit | verdict | delta | 95% CI | MDE | samples |",
			"| --- | --- | ---: | --- | ---: | ---: |",
		);
		for (const unit of artifact.comparison.units) {
			const mde = unit.mdePercent === undefined ? "-" : `±${unit.mdePercent.toFixed(1)}%`;
			lines.push(
				`| ${markdownCell(`${unit.file}: ${unit.name}`)} | ${unit.verdict} | ${unit.deltaPercent >= 0 ? "+" : ""}${unit.deltaPercent.toFixed(1)}% | ${confidenceCell(unit)} | ${mde} | ${unit.samples} |`,
			);
		}
	}

	lines.push("", "## Suites", "");
	for (const file of artifact.files) {
		lines.push(`### ${file.file}`, "", file.description, "");
		const benches = file.results.filter((result): result is BenchJson => result.kind === "bench");
		if (benches.length > 0) {
			lines.push("| unit | p50 | p95 | p99 | max | n | verdict |", "| --- | ---: | ---: | ---: | ---: | ---: | --- |");
			for (const item of benches) {
				lines.push(
					`| ${markdownCell(item.name)} | ${fmtMs(item.stats.p50Ms)} | ${fmtMs(item.stats.p95Ms)} | ${fmtMs(item.stats.p99Ms)} | ${fmtMs(item.stats.maxMs)} | ${item.stats.count} | ${item.verdict ?? "-"} |`,
				);
			}
			lines.push("");
		}
		for (const item of file.results) {
			if (item.kind === "compare") {
				lines.push(
					`- compare \`${item.name}\`: ${item.winner ? `winner ${item.winner}` : "no clear winner"}${item.equalOk ? "" : " (equality failed)"}`,
				);
			}
			if (item.kind === "task") lines.push(`- task \`${item.name}\`: ${item.ok ? "ok" : "FAILED"}`);
		}
		lines.push("");
	}

	if (history && history.length > 0) {
		lines.push("## History", "", "| unit | runs | first | last | median | slope/run |", "| --- | ---: | ---: | ---: | ---: | ---: |");
		for (const summary of history.slice(0, 50)) {
			lines.push(
				`| ${markdownCell(`${summary.file}: ${summary.name}${summary.metric ? ` ${summary.metric}` : ""}`)} | ${summary.runs} | ${summary.first.toFixed(2)} | ${summary.last.toFixed(2)} | ${summary.median.toFixed(2)} | ${summary.slopePercent >= 0 ? "+" : ""}${summary.slopePercent.toFixed(2)}% |`,
			);
		}
		lines.push("");
	}

	return lines.join("\n");
}

/** One JSONL line per unit plus a header line: the lightweight local history. */
export function historyLines(artifact: RunnerJson): unknown[] {
	const at = artifact.generatedAt;
	const lines: unknown[] = [
		{ schema: "benchkit-history/v1", at, environment: artifact.environment, ...(artifact.git === undefined ? {} : { git: artifact.git }) },
	];
	for (const file of artifact.files) {
		for (const result of file.results) {
			const common = { at, file: file.file, kind: result.kind, name: result.name };
			if (result.kind === "bench") {
				lines.push({ ...common, metric: "p50 ms", value: result.stats.p50Ms, higherIsBetter: false, verdict: result.verdict ?? null });
				lines.push({ ...common, metric: "p95 ms", value: result.stats.p95Ms, higherIsBetter: false });
				continue;
			}
			if (result.kind === "compare") {
				lines.push({ ...common, winner: result.winner, equalOk: result.equalOk });
				continue;
			}
			const metrics = metricsOf(result.data);
			if (!metrics) {
				lines.push({ ...common, ok: result.ok });
				continue;
			}
			for (const [name, item] of Object.entries(metrics)) {
				lines.push({ ...common, metric: name, value: item.value, higherIsBetter: item.higherIsBetter, ok: result.ok });
			}
		}
	}

	return lines;
}
