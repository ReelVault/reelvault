import type { EnvironmentFingerprint } from "./environment.utils";
import type { GitInfo } from "./git.utils";
import { percentile } from "./latency.utils";
import { isTaskMetrics, type TaskMetrics } from "./metrics.utils";

export const DEFAULT_MIN_DELTA_PERCENT = 3;
/**
 * Task metrics are one number per run and drift across runs on a loaded host;
 * a delta smaller than this is not a claim. Repeated runs tighten it.
 */
export const DEFAULT_TASK_MIN_DELTA_PERCENT = 20;

export const MIN_SAMPLES_FOR_VERDICT = 8;
/**
 * Independent process runs needed per side before the verdict switches from
 * within-run samples to run medians. Three runs can prove equivalence (TOST),
 * but the smallest achievable Mann–Whitney p at 3 vs 3 is 0.1, so they can
 * never prove a difference.
 */
export const MIN_RUNS_FOR_VERDICT = 3;
/** Bootstrap resamples for the median-delta confidence interval. */
const BOOTSTRAP_RESAMPLES = 500;
/** Two-sided confidence level of the interval. */
const CONFIDENCE = 0.95;

/**
 * Four honest states: a proven improvement/regression, a proven equivalence
 * within the practical threshold, or not enough evidence either way.
 */
export type Verdict = "faster" | "slower" | "equivalent" | "inconclusive";

export interface BenchBaselineEntry {
	kind: "bench";
	file: string;
	name: string;
	/** Raw per-iteration samples (ms) of one representative run. */
	samples: number[];
	p50Ms: number;
	/**
	 * Median of each independent process run (`--repeat`). With at least
	 * `MIN_RUNS_FOR_VERDICT` on both sides these are the observations: samples
	 * inside one run are not independent of each other.
	 */
	runMedians?: number[];
}

/**
 * A task's flattened metrics (throughput, latency, memory, CPU). Tasks return
 * one number per metric per run, so comparisons are delta-based; a metric that
 * kept several run samples is compared by range instead.
 */
export interface TaskBaselineEntry {
	kind: "task";
	file: string;
	name: string;
	metrics: TaskMetrics;
}

/**
 * An interleaved A/B comparison saved per variant: the raw per-round ns/op
 * samples go through the same significance machinery as bench units, so both
 * variants of an exploratory comparison stay tracked over time.
 */
export interface CompareBaselineEntry {
	kind: "compare";
	file: string;
	name: string;
	equalOk: boolean;
	variants: Record<string, number[]>;
}

export type BaselineEntry = BenchBaselineEntry | TaskBaselineEntry | CompareBaselineEntry;

/**
 * The current baseline shape: the environment fingerprint next to the entries.
 * The package is not published, so there is exactly one schema and no
 * backward compatibility: a stale local baseline is regenerated.
 */
export interface BaselineFile {
	schema: "benchkit-baseline/v2";
	generatedAt: string;
	/** The harness version that wrote the file; informational, never a refusal reason. */
	benchkitVersion?: string;
	/** Checkout the numbers came from; informational, so a stale baseline is visible. */
	git?: GitInfo;
	environment?: EnvironmentFingerprint;
	entries: BaselineEntry[];
}

export interface BaselineComparison {
	file: string;
	name: string;
	verdict: Verdict;
	/** Median change vs the baseline, percent (negative = faster). */
	deltaPercent: number;
	samples: number;
	/** Bootstrap confidence interval of that delta, percent; absent for a single-sample metric. */
	ciLowPercent?: number;
	ciHighPercent?: number;
	/** Two-sided Mann–Whitney p-value before multiple-comparison correction. */
	pValue?: number;
	/** Benjamini–Hochberg adjusted p-value; the verdict is gated on this one. */
	adjustedPValue?: number;
	/** Approximate minimum detectable effect (percent) at 80% power; large means "underpowered", not "no change". */
	mdePercent?: number;
}

/**
 * Percent change of `current` against `baseline`. The denominator is the
 * baseline magnitude, so a negative baseline keeps the sign of the change. A
 * zero baseline cannot be expressed as a percentage: any nonzero move is a
 * full ±100% change, and 0 → 0 stays 0.
 */
export function relativeDeltaPercent(current: number, baseline: number): number {
	if (baseline !== 0) return ((current - baseline) / Math.abs(baseline)) * 100;
	if (current === 0) return 0;

	return current > 0 ? 100 : -100;
}

/**
 * Mann–Whitney U z-score (normal approximation, tie-corrected) for current
 * samples vs baseline samples. Latency distributions are not normal, so the
 * test runs on ranks, not means.
 */
export function mannWhitneyZ(current: readonly number[], baseline: readonly number[]): number {
	const n1 = current.length;
	const n2 = baseline.length;
	if (n1 === 0 || n2 === 0) return 0;

	const tagged: Array<{ value: number; fromCurrent: boolean }> = [
		...current.map((value) => ({ value, fromCurrent: true })),
		...baseline.map((value) => ({ value, fromCurrent: false })),
	];
	tagged.sort((left, right) => left.value - right.value);

	let rankSumCurrent = 0;
	let i = 0;
	while (i < tagged.length) {
		const value = tagged[i]?.value;
		let j = i;
		while (j + 1 < tagged.length && tagged[j + 1]?.value === value) j++;

		const averageRank = (i + j) / 2 + 1;
		for (let k = i; k <= j; k++) {
			const item = tagged[k];
			if (item?.fromCurrent) rankSumCurrent += averageRank;
		}

		i = j + 1;
	}

	const u1 = rankSumCurrent - (n1 * (n1 + 1)) / 2;
	const mu = (n1 * n2) / 2;

	let tieSum = 0;
	let run = 1;
	for (let k = 1; k < tagged.length; k++) {
		const value = tagged[k]?.value;
		const previous = tagged[k - 1]?.value;
		if (value === previous) {
			run++;
		} else {
			tieSum += run ** 3 - run;
			run = 1;
		}
	}

	tieSum += run ** 3 - run;

	const n = n1 + n2;
	const variance = ((n1 * n2) / 12) * ((n ** 3 - n - tieSum) / (n ** 2 - n));
	if (variance <= 0) return 0;

	return (u1 - mu) / Math.sqrt(variance);
}

/** Standard normal CDF (Abramowitz–Stegun erf approximation, |error| < 1.5e-7). */
function normalCdf(z: number): number {
	const x = Math.abs(z) / Math.SQRT2;
	const t = 1 / (1 + 0.3275911 * x);
	const erf = 1 - ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t * Math.exp(-x * x);

	return z >= 0 ? (1 + erf) / 2 : (1 - erf) / 2;
}

/** Two-sided p-value of a z-score. */
export function twoSidedPValue(z: number): number {
	return Math.min(1, 2 * (1 - normalCdf(Math.abs(z))));
}

/** Deterministic 32-bit PRNG (mulberry32) so a bootstrap CI is reproducible. */
function seededRandom(seed: number): () => number {
	let state = seed >>> 0;

	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let t = state;
		t = Math.imul(t ^ (t >>> 15), t | 1);
		t ^= t + Math.imul(t ^ (t >>> 7), t | 61);

		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

function hashSeed(text: string): number {
	let hash = 2166136261;
	for (let index = 0; index < text.length; index++) {
		hash ^= text.charCodeAt(index);
		hash = Math.imul(hash, 16777619);
	}

	return hash >>> 0;
}

function resampleMedian(values: readonly number[], random: () => number): number {
	const drawn: number[] = [];
	for (let index = 0; index < values.length; index++) drawn.push(values[Math.floor(random() * values.length)] ?? 0);

	return percentile(drawn, 50);
}

/**
 * Bootstrap confidence interval of the median delta between two samples,
 * percent. Deterministic: the PRNG is seeded by `seedText` (the unit key), so
 * the same data always yields the same interval.
 */
export function bootstrapMedianDeltaCi(
	current: readonly number[],
	baseline: readonly number[],
	seedText: string,
): { lowPercent: number; highPercent: number } {
	const random = seededRandom(hashSeed(seedText));
	const deltas: number[] = [];
	for (let index = 0; index < BOOTSTRAP_RESAMPLES; index++) {
		const currentMedian = resampleMedian(current, random);
		const baselineMedian = resampleMedian(baseline, random);
		deltas.push(relativeDeltaPercent(currentMedian, baselineMedian));
	}

	const alphaPercent = ((1 - CONFIDENCE) / 2) * 100;

	return { lowPercent: percentile(deltas, alphaPercent), highPercent: percentile(deltas, 100 - alphaPercent) };
}

/** Bootstrap confidence interval of one sample's median (same deterministic PRNG as the delta CI). */
export function bootstrapMedianCi(values: readonly number[], seedText: string): { low: number; high: number } {
	const random = seededRandom(hashSeed(seedText));
	const medians: number[] = [];
	for (let index = 0; index < BOOTSTRAP_RESAMPLES; index++) medians.push(resampleMedian(values, random));

	return { low: percentile(medians, 2.5), high: percentile(medians, 97.5) };
}

/**
 * Benjamini–Hochberg adjusted p-values, in input order. With ~170 units per
 * run, a raw p < 0.05 would declare several pure-noise units significant.
 */
export function benjaminiHochberg(pValues: readonly number[]): number[] {
	// A NaN or out-of-range p-value would poison every rank below it; clamp it to 1.
	const indexed = pValues
		.map((value, index) => ({ value: Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 1, index }))
		.toSorted((left, right) => left.value - right.value);
	const adjusted = Array.from({ length: pValues.length }, () => 1);
	let runningMin = 1;
	for (let rank = indexed.length; rank >= 1; rank--) {
		const item = indexed[rank - 1];
		if (!item) continue;
		runningMin = Math.min(runningMin, (item.value * indexed.length) / rank);
		adjusted[item.index] = Math.min(1, runningMin);
	}

	return adjusted;
}

export interface BaselineCompareOptions {
	/** Deltas below this magnitude count as unchanged regardless of significance. */
	minDeltaPercent?: number;
	/** Same, for task metrics (they are noisier than micro samples). */
	taskMinDeltaPercent?: number;
	/** The unit filter of the run: a baseline unit it excludes is not "missing", it was not asked for. */
	only?: RegExp | undefined;
}

/** True for plain objects — the shape baseline JSON parses into. */
function isRecordValue(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isString(value: unknown): value is string {
	return typeof value === "string";
}

/** Reads saved git provenance; a malformed one is treated as absent. */
function gitOf(value: unknown): GitInfo | undefined {
	if (!isRecordValue(value)) return undefined;
	const { commit, branch, dirty, filesChanged } = value;
	if (!isString(commit) || !isString(branch) || typeof dirty !== "boolean" || typeof filesChanged !== "number") return undefined;

	return { commit, branch, dirty, filesChanged };
}

/** Reads a saved fingerprint field by field; a malformed one is treated as absent. */
function environmentOf(value: unknown): EnvironmentFingerprint | undefined {
	if (!isRecordValue(value)) return undefined;
	const { platform, arch, kernelRelease, cpuModel, cpuCount, totalMemoryBytes, bunVersion, loadAverage, cpuGovernor } = value;
	if (!isString(platform) || !isString(arch) || !isString(kernelRelease) || !isString(cpuModel) || !isString(bunVersion)) return undefined;
	if (typeof cpuCount !== "number" || typeof totalMemoryBytes !== "number") return undefined;
	if (!Array.isArray(loadAverage) || loadAverage.length !== 3) return undefined;
	const samples: unknown[] = loadAverage;
	const [one, five, fifteen] = samples;
	if (typeof one !== "number" || typeof five !== "number" || typeof fifteen !== "number") return undefined;
	if (cpuGovernor !== undefined && !isString(cpuGovernor)) return undefined;

	return {
		platform,
		arch,
		kernelRelease,
		cpuModel,
		cpuCount,
		totalMemoryBytes,
		bunVersion,
		loadAverage: [one, five, fifteen],
		...(cpuGovernor === undefined ? {} : { cpuGovernor }),
	};
}

function isFiniteNumberArray(value: unknown): value is number[] {
	return Array.isArray(value) && value.every((item) => typeof item === "number" && Number.isFinite(item));
}

/** Shape check of one saved entry: enough to compare it, and strict enough that NaN never enters the math. */
function isBaselineEntry(value: unknown): value is BaselineEntry {
	if (!isRecordValue(value)) return false;
	if (!isString(value.file) || !isString(value.name)) return false;
	if (value.kind === "bench") {
		if (!isFiniteNumberArray(value.samples) || typeof value.p50Ms !== "number" || !Number.isFinite(value.p50Ms)) return false;

		return value.runMedians === undefined || isFiniteNumberArray(value.runMedians);
	}
	if (value.kind === "task") return isTaskMetrics(value.metrics);
	if (value.kind === "compare") {
		if (typeof value.equalOk !== "boolean" || !isRecordValue(value.variants)) return false;

		return Object.values(value.variants).every((samples) => isFiniteNumberArray(samples));
	}

	return false;
}

/** Reads a saved baseline of the current schema into its normalized shape. */
export function normalizeBaselineFile(raw: unknown): BaselineFile | undefined {
	if (!isRecordValue(raw)) return undefined;
	if (raw.schema !== "benchkit-baseline/v2") return undefined;
	if (!Array.isArray(raw.entries)) return undefined;

	const generatedAt = isString(raw.generatedAt) ? raw.generatedAt : "";
	const benchkitVersion = isString(raw.benchkitVersion) ? raw.benchkitVersion : undefined;
	const git = gitOf(raw.git);
	const environment = environmentOf(raw.environment);
	// A malformed entry means a corrupt file: refuse it instead of silently
	// turning it into "missing units" during a later comparison.
	if (!raw.entries.every(isBaselineEntry)) return undefined;
	const entries = raw.entries;

	return {
		schema: "benchkit-baseline/v2",
		generatedAt,
		...(benchkitVersion === undefined ? {} : { benchkitVersion }),
		...(git === undefined ? {} : { git }),
		...(environment === undefined ? {} : { environment }),
		entries,
	};
}

/**
 * Verdict for a statistically tested delta:
 *   - the whole CI inside ±minDeltaPercent → equivalent (TOST-style, conservative 95% CI),
 *   - CI excludes zero, |delta| ≥ threshold and p < 0.05 → faster/slower,
 *   - anything else → inconclusive (a wide CI is a power limit, not a pass).
 */
function timedVerdict(
	deltaPercent: number,
	minDeltaPercent: number,
	ci: { lowPercent: number; highPercent: number },
	pValue: number | undefined,
): Verdict {
	if (ci.lowPercent > -minDeltaPercent && ci.highPercent < minDeltaPercent) return "equivalent";
	const excludesZero = ci.lowPercent > 0 || ci.highPercent < 0;
	if (Math.abs(deltaPercent) >= minDeltaPercent && excludesZero && (pValue ?? 1) < 0.05) return deltaPercent < 0 ? "faster" : "slower";

	return "inconclusive";
}

function bitCount(value: number): number {
	let count = 0;
	for (let rest = value; rest > 0; rest &= rest - 1) count++;

	return count;
}

/** Mann–Whitney U with half credit for ties. */
function uStatistic(left: readonly number[], right: readonly number[]): number {
	let u = 0;
	for (const a of left) {
		for (const b of right) {
			if (a > b) u += 1;
			else if (a === b) u += 0.5;
		}
	}

	return u;
}

/**
 * Exact two-sided permutation p-value of Mann–Whitney U. The normal
 * approximation is anti-conservative for the 3–8 values per side a repeated run
 * produces, so small run sets enumerate every split of the pooled sample
 * instead. Returns undefined when the enumeration would be too large.
 */
function exactMannWhitneyPValue(current: readonly number[], baseline: readonly number[]): number | undefined {
	const total = current.length + baseline.length;
	if (total > 16) return undefined;
	const pooled = [...current, ...baseline];
	const observed = Math.abs(uStatistic(current, baseline) - (current.length * baseline.length) / 2);
	let splits = 0;
	let atLeast = 0;
	for (let mask = 0; mask < 1 << total; mask++) {
		if (bitCount(mask) !== current.length) continue;
		const left: number[] = [];
		const right: number[] = [];
		for (let index = 0; index < total; index++) {
			const value = pooled[index] ?? 0;
			if ((mask >> index) & 1) left.push(value);
			else right.push(value);
		}
		const distance = Math.abs(uStatistic(left, right) - (current.length * baseline.length) / 2);
		splits++;
		if (distance >= observed - 1e-9) atLeast++;
	}

	return splits > 0 ? atLeast / splits : undefined;
}

/** Approximate minimum detectable effect at 80% power from the CI half-width (z·SE). */
function mdeFromCi(ci: { lowPercent: number; highPercent: number }): number {
	const halfWidth = (ci.highPercent - ci.lowPercent) / 2;

	return halfWidth * ((1.959964 + 0.841621) / 1.959964);
}

/** One sample-set comparison: delta, bootstrap CI, p-value and MDE, shared by every entry kind. */
function compareSampleSets(
	file: string,
	name: string,
	currentSamples: readonly number[],
	baselineSamples: readonly number[],
	options: BaselineCompareOptions = {},
	fromRuns = false,
): BaselineComparison {
	const minDeltaPercent = options.minDeltaPercent ?? DEFAULT_MIN_DELTA_PERCENT;
	const minSamples = fromRuns ? MIN_RUNS_FOR_VERDICT : MIN_SAMPLES_FOR_VERDICT;
	const baseMedian = percentile(baselineSamples, 50);
	const currentMedian = percentile(currentSamples, 50);
	const deltaPercent = relativeDeltaPercent(currentMedian, baseMedian);
	const enoughSamples = currentSamples.length >= minSamples && baselineSamples.length >= minSamples;
	const comparison: BaselineComparison = {
		file,
		name,
		verdict: "inconclusive",
		deltaPercent,
		samples: currentSamples.length,
	};
	if (!enoughSamples) return comparison;

	const ci = bootstrapMedianDeltaCi(currentSamples, baselineSamples, `${file}/${name}`);
	const pValue =
		(fromRuns ? exactMannWhitneyPValue(currentSamples, baselineSamples) : undefined) ??
		twoSidedPValue(mannWhitneyZ(currentSamples, baselineSamples));
	comparison.verdict = timedVerdict(deltaPercent, minDeltaPercent, ci, pValue);
	comparison.ciLowPercent = ci.lowPercent;
	comparison.ciHighPercent = ci.highPercent;
	comparison.pValue = pValue;
	comparison.mdePercent = mdeFromCi(ci);

	return comparison;
}

/** Compares one current bench unit against its baseline counterpart. */
export function compareBaselineEntry(
	entry: BenchBaselineEntry,
	baseline: BenchBaselineEntry,
	options: BaselineCompareOptions = {},
): BaselineComparison {
	// Independent runs beat many samples from one run: samples inside a run share
	// its JIT, thermal and background-load state.
	const fromRuns = (entry.runMedians?.length ?? 0) >= MIN_RUNS_FOR_VERDICT && (baseline.runMedians?.length ?? 0) >= MIN_RUNS_FOR_VERDICT;
	const currentSamples = fromRuns ? (entry.runMedians ?? []) : entry.samples;
	const baselineSamples = fromRuns ? (baseline.runMedians ?? []) : baseline.samples;

	return compareSampleSets(entry.file, entry.name, currentSamples, baselineSamples, options, fromRuns);
}

/** Direction of a metric delta: `higherIsBetter` flips the sign; below the threshold there is no claim. */
function metricVerdict(deltaPercent: number, higherIsBetter: boolean, minDeltaPercent: number): Verdict {
	if (Math.abs(deltaPercent) < minDeltaPercent) return "equivalent";
	const improved = higherIsBetter ? deltaPercent > 0 : deltaPercent < 0;

	return improved ? "faster" : "slower";
}

/** True when two sample ranges do not overlap (the metric really moved). */
function rangesSeparated(current: readonly number[], baseline: readonly number[]): boolean {
	const currentLow = Math.min(...current);
	const currentHigh = Math.max(...current);
	const baselineLow = Math.min(...baseline);
	const baselineHigh = Math.max(...baseline);

	return currentLow > baselineHigh || currentHigh < baselineLow;
}

/**
 * Compares a task's metric map against its baseline: one comparison row per
 * metric, named after the metric key. A metric with several run samples on both
 * sides needs separated ranges; a single number per side is delta-based with the
 * task threshold and no significance verdict.
 */
export function compareTaskMetrics(
	entry: TaskBaselineEntry,
	baseline: TaskBaselineEntry,
	options: BaselineCompareOptions = {},
): { comparisons: BaselineComparison[]; missingInBaseline: number } {
	const minDeltaPercent = options.taskMinDeltaPercent ?? DEFAULT_TASK_MIN_DELTA_PERCENT;
	const comparisons: BaselineComparison[] = [];
	let missingInBaseline = 0;

	for (const [key, current] of Object.entries(entry.metrics)) {
		const base = baseline.metrics[key];
		if (!base) {
			missingInBaseline++;
			continue;
		}

		const currentSamples = current.samples;
		const baselineSamples = base.samples;
		// The range test reads the samples, so the magnitude must come from the same
		// place: a stale `value` can otherwise disagree with the samples behind it.
		const currentValue = currentSamples && currentSamples.length > 0 ? percentile(currentSamples, 50) : current.value;
		const baselineValue = baselineSamples && baselineSamples.length > 0 ? percentile(baselineSamples, 50) : base.value;
		const deltaPercent = relativeDeltaPercent(currentValue, baselineValue);
		const repeated = currentSamples && baselineSamples && currentSamples.length >= 2 && baselineSamples.length >= 2;
		let verdict: Verdict;
		if (repeated) {
			verdict = rangesSeparated(currentSamples, baselineSamples)
				? metricVerdict(deltaPercent, current.higherIsBetter, minDeltaPercent)
				: "inconclusive";
		} else {
			// One number per side has no confidence interval: a small delta is not evidence of no change.
			verdict =
				Math.abs(deltaPercent) < minDeltaPercent ? "inconclusive" : metricVerdict(deltaPercent, current.higherIsBetter, minDeltaPercent);
		}

		comparisons.push({
			file: entry.file,
			name: key,
			verdict,
			deltaPercent,
			samples: currentSamples?.length ?? 1,
		});
	}

	return { comparisons, missingInBaseline };
}

/** Matches current entries against baseline entries by `file` + `name`. */
export function compareWithBaseline(
	current: readonly BaselineEntry[],
	baseline: readonly BaselineEntry[],
	options: BaselineCompareOptions = {},
): { comparisons: BaselineComparison[]; missingInBaseline: number; missingInCurrent: number } {
	const byKey = new Map(baseline.map((entry) => [`${entry.file}/${entry.name}`, entry]));
	const currentKeys = new Set(current.map((entry) => `${entry.file}/${entry.name}`));
	const comparisons: BaselineComparison[] = [];
	let missingInBaseline = 0;

	for (const entry of current) {
		const match = byKey.get(`${entry.file}/${entry.name}`);
		if (!match || match.kind !== entry.kind) {
			missingInBaseline++;
			continue;
		}

		if (entry.kind === "bench" && match.kind === "bench") {
			comparisons.push(compareBaselineEntry(entry, match, options));
		} else if (entry.kind === "task" && match.kind === "task") {
			const result = compareTaskMetrics(entry, match, options);
			comparisons.push(...result.comparisons);
			missingInBaseline += result.missingInBaseline;
		} else if (entry.kind === "compare" && match.kind === "compare") {
			for (const [variant, samples] of Object.entries(entry.variants)) {
				const baselineSamples = match.variants[variant];
				if (!baselineSamples) {
					missingInBaseline++;
					continue;
				}
				comparisons.push(compareSampleSets(entry.file, `${entry.name} ${variant}`, samples, baselineSamples, options));
			}
		}
	}

	const missingInCurrent = baseline.filter((entry) => {
		// A unit excluded by `--only` was not asked for; it is not a missing result.
		if (options.only && !options.only.test(entry.name)) return false;

		return !currentKeys.has(`${entry.file}/${entry.name}`);
	}).length;
	const corrected = applyMultipleComparisonCorrection(comparisons);

	return { comparisons: corrected, missingInBaseline, missingInCurrent };
}

/**
 * Benjamini–Hochberg over every comparison that carries a p-value: a verdict
 * only survives when its corrected p stays below 0.05.
 */
function applyMultipleComparisonCorrection(comparisons: BaselineComparison[]): BaselineComparison[] {
	const tested = comparisons.filter((comparison) => comparison.pValue !== undefined);
	if (tested.length === 0) return comparisons;

	const adjusted = benjaminiHochberg(tested.map((comparison) => comparison.pValue ?? 1));
	const corrected = new Map<BaselineComparison, number>();
	for (let index = 0; index < tested.length; index++) {
		const comparison = tested[index];
		if (comparison) corrected.set(comparison, adjusted[index] ?? 1);
	}

	return comparisons.map((comparison) => {
		const adjustedP = corrected.get(comparison);
		if (adjustedP === undefined) return comparison;
		const withAdjusted = { ...comparison, adjustedPValue: adjustedP };
		if (adjustedP >= 0.05 && (comparison.verdict === "faster" || comparison.verdict === "slower"))
			return { ...withAdjusted, verdict: "inconclusive" };

		return withAdjusted;
	});
}
