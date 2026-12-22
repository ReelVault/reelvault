import { percentile, summarizeLatencies } from "./latency.utils";
import { latencyCells, printTable } from "./report.utils";

export interface MicroBenchmarkResult {
	name: string;
	timesMs: number[];
	/** Number of rows when the measured operation returns an array (SQL benchmarks). */
	rows?: number;
	/** Calls per timed sample (opt-in batch). */
	batch?: number;
	/** Relative standard error of the mean, percent. */
	rsePercent?: number;
	/** Tukey-classified samples outside the fences; they are reported, never dropped. */
	outliers?: { mild: number; severe: number };
	/** Median of the second half against the first half, percent: a drifting series is not steady state. */
	trendPercent?: number;
	/** Lag-1 autocorrelation: samples that depend on their predecessor are not independent. */
	lag1Autocorrelation?: number;
	/** A span far beyond the IQR: the sample may mix two modes (e.g. GC on/off). */
	bimodalHint?: boolean;
}

export interface MicroOptions {
	warmup?: number;
	/**
	 * Fixed sample count. Without it the run samples adaptively until the
	 * relative standard error reaches `targetRsePercent` or `maxTimeMs` runs out.
	 */
	iterations?: number;
	/** Stop adaptive sampling once the mean's RSE is at or below this (default 2%). */
	targetRsePercent?: number;
	/** Time budget for the measured samples, warmup excluded (default 2000 ms). */
	maxTimeMs?: number;
	/**
	 * Calls per timed sample, for operations below the clock resolution. Opt-in
	 * on purpose: it multiplies every side effect of the operation by `batch`.
	 */
	batch?: number;
}

const NS_PER_MS = 1_000_000;
const DEFAULT_TARGET_RSE_PERCENT = 2;
const DEFAULT_MAX_TIME_MS = 2_000;
const MIN_ADAPTIVE_ITERATIONS = 12;
const MAX_ADAPTIVE_ITERATIONS = 10_000;

/** Monotonic clock in ms with Bun's nanosecond resolution. */
function nowMs(): number {
	return Bun.nanoseconds() / NS_PER_MS;
}

/** Tukey fences and the mean's relative standard error, over samples that are kept as measured. */
function diagnose(
	timesMs: readonly number[],
): Pick<MicroBenchmarkResult, "rsePercent" | "outliers" | "trendPercent" | "lag1Autocorrelation" | "bimodalHint"> {
	const count = timesMs.length;
	if (count === 0) return {};
	const sorted = timesMs.toSorted((left, right) => left - right);
	const q1 = percentile(sorted, 25);
	const q3 = percentile(sorted, 75);
	const iqr = q3 - q1;
	const mildLow = q1 - 1.5 * iqr;
	const mildHigh = q3 + 1.5 * iqr;
	const severeLow = q1 - 3 * iqr;
	const severeHigh = q3 + 3 * iqr;
	let mild = 0;
	let severe = 0;
	for (const value of sorted) {
		if (value < severeLow || value > severeHigh) severe++;
		else if (value < mildLow || value > mildHigh) mild++;
	}

	const mean = timesMs.reduce((total, value) => total + value, 0) / count;
	const variance = timesMs.reduce((total, value) => total + (value - mean) ** 2, 0) / Math.max(count - 1, 1);
	const rsePercent = mean > 0 ? (Math.sqrt(variance) / Math.sqrt(count) / mean) * 100 : 0;
	const half = Math.floor(count / 2);
	const firstHalf = percentile(timesMs.slice(0, half), 50);
	const secondHalf = percentile(timesMs.slice(count - half), 50);
	const trendPercent = firstHalf > 0 ? ((secondHalf - firstHalf) / firstHalf) * 100 : 0;

	// Independence: a JIT tier change or GC cycle leaves the samples correlated with their predecessor.
	let covariance = 0;
	let totalVariance = 0;
	for (let index = 0; index < count; index++) {
		const centered = (timesMs[index] ?? 0) - mean;
		totalVariance += centered * centered;
		if (index > 0) covariance += centered * ((timesMs[index - 1] ?? 0) - mean);
	}
	const lag1Autocorrelation = totalVariance > 0 ? covariance / totalVariance : 0;
	const span = (sorted[count - 1] ?? 0) - (sorted[0] ?? 0);
	const bimodalHint = count >= 12 && iqr > 0 && span > 4 * iqr;

	return { rsePercent, outliers: { mild, severe }, trendPercent, lag1Autocorrelation, bimodalHint };
}

/** A drift-free upper bound on the sample count from the time budget and the first samples. */
function adaptiveCap(firstSampleMs: number): number {
	if (firstSampleMs <= 0) return MAX_ADAPTIVE_ITERATIONS;

	return Math.min(MAX_ADAPTIVE_ITERATIONS, Math.max(MIN_ADAPTIVE_ITERATIONS, Math.ceil(DEFAULT_MAX_TIME_MS / firstSampleMs)));
}

function needsMoreSamples(timesMs: readonly number[], targetRsePercent: number): boolean {
	if (timesMs.length < MIN_ADAPTIVE_ITERATIONS) return true;
	const mean = timesMs.reduce((total, value) => total + value, 0) / timesMs.length;
	if (mean <= 0) return false;
	const variance = timesMs.reduce((total, value) => total + (value - mean) ** 2, 0) / Math.max(timesMs.length - 1, 1);
	const rsePercent = (Math.sqrt(variance) / Math.sqrt(timesMs.length) / mean) * 100;

	return rsePercent > targetRsePercent;
}

/** Runs `operation` `warmup` times (default 10), then times samples until the RSE target or the budget is met. */
export function measure(name: string, operation: (iteration: number) => unknown, options: MicroOptions = {}): MicroBenchmarkResult {
	const warmup = options.warmup ?? 10;
	const targetRsePercent = options.targetRsePercent ?? DEFAULT_TARGET_RSE_PERCENT;
	const budgetMs = options.maxTimeMs ?? DEFAULT_MAX_TIME_MS;
	const batch = Math.max(options.batch ?? 1, 1);
	let cursor = 0;
	for (let index = 0; index < warmup; index++) operation(cursor++);

	const timesMs: number[] = [];
	const startedAt = nowMs();
	let maxIterations = options.iterations ?? MAX_ADAPTIVE_ITERATIONS;
	while (timesMs.length < maxIterations) {
		const sampleStartedAt = nowMs();
		for (let call = 0; call < batch; call++) operation(cursor++);
		const sampleMs = (nowMs() - sampleStartedAt) / batch;
		timesMs.push(sampleMs);
		if (options.iterations === undefined) {
			if (timesMs.length === 1) maxIterations = adaptiveCap(sampleMs);
			if (!needsMoreSamples(timesMs, targetRsePercent)) break;
		}
		if (nowMs() - startedAt >= budgetMs) break;
	}

	return { name, timesMs, batch, ...diagnose(timesMs) };
}

/** Async `measure`: warmup (default 5), then adaptive or fixed samples; `batch` awaits that many calls per sample. */
export async function measureAsync(
	name: string,
	operation: (iteration: number) => Promise<unknown>,
	options: MicroOptions = {},
): Promise<MicroBenchmarkResult> {
	const warmup = options.warmup ?? 5;
	const targetRsePercent = options.targetRsePercent ?? DEFAULT_TARGET_RSE_PERCENT;
	const budgetMs = options.maxTimeMs ?? DEFAULT_MAX_TIME_MS;
	const batch = Math.max(options.batch ?? 1, 1);
	let cursor = 0;
	for (let index = 0; index < warmup; index++) await operation(cursor++);

	const timesMs: number[] = [];
	const startedAt = nowMs();
	let maxIterations = options.iterations ?? MAX_ADAPTIVE_ITERATIONS;
	while (timesMs.length < maxIterations) {
		const sampleStartedAt = nowMs();
		for (let call = 0; call < batch; call++) await operation(cursor++);
		const sampleMs = (nowMs() - sampleStartedAt) / batch;
		timesMs.push(sampleMs);
		if (options.iterations === undefined) {
			if (timesMs.length === 1) maxIterations = adaptiveCap(sampleMs);
			if (!needsMoreSamples(timesMs, targetRsePercent)) break;
		}
		if (nowMs() - startedAt >= budgetMs) break;
	}

	return { name, timesMs, batch, ...diagnose(timesMs) };
}

/** Adds the measured operation's row count when it produced an array. */
function withRows(result: MicroBenchmarkResult, produced: unknown): MicroBenchmarkResult {
	return Array.isArray(produced) ? { ...result, rows: produced.length } : result;
}

/** `measure` plus the row count of one extra call, for operations that return a result set. */
export function benchmark(name: string, operation: (iteration: number) => unknown, options: MicroOptions = {}): MicroBenchmarkResult {
	return withRows(measure(name, operation, options), operation(-1));
}

/** `measureAsync` plus the row count of one extra call, for operations that return a result set. */
export async function benchmarkAsync(
	name: string,
	operation: (iteration: number) => Promise<unknown>,
	options: MicroOptions = {},
): Promise<MicroBenchmarkResult> {
	return withRows(await measureAsync(name, operation, options), await operation(-1));
}

function outlierCell(outliers: MicroBenchmarkResult["outliers"]): string {
	if (!outliers || (outliers.mild === 0 && outliers.severe === 0)) return "-";

	return `${outliers.mild}/${outliers.severe}`;
}

function sampleWarnings(result: MicroBenchmarkResult): string[] {
	const warnings: string[] = [];
	const severe = result.outliers?.severe ?? 0;
	if (severe > 0) warnings.push(`${result.name}: ${severe} severe outlier(s) kept in the sample`);
	if (result.trendPercent !== undefined && Math.abs(result.trendPercent) > 10) {
		warnings.push(
			`${result.name}: drifting (${result.trendPercent >= 0 ? "+" : ""}${result.trendPercent.toFixed(1)}% first → second half)`,
		);
	}
	if (result.lag1Autocorrelation !== undefined && Math.abs(result.lag1Autocorrelation) > 0.3) {
		warnings.push(`${result.name}: autocorrelated samples (lag-1 ${result.lag1Autocorrelation.toFixed(2)})`);
	}
	if (result.bimodalHint) warnings.push(`${result.name}: multimodal distribution (span ≫ IQR)`);

	return warnings;
}

export function printMicroResults(results: readonly MicroBenchmarkResult[], title = "Results (lower is better)"): void {
	printTable(
		title,
		["benchmark", "p50", "p95", "p99", "max", "n", "batch", "rse", "outl", "trend", "rows"],
		results.map((result) => [
			result.name,
			...latencyCells(summarizeLatencies(result.timesMs)),
			String(result.timesMs.length),
			String(result.batch ?? 1),
			result.rsePercent === undefined ? "-" : `${result.rsePercent.toFixed(1)}%`,
			outlierCell(result.outliers),
			result.trendPercent === undefined ? "-" : `${result.trendPercent >= 0 ? "+" : ""}${result.trendPercent.toFixed(1)}%`,
			result.rows === undefined ? "-" : String(result.rows),
		]),
	);
	const warnings = results.flatMap((result) => sampleWarnings(result));
	if (warnings.length > 0) console.warn(`[benchkit] sample warnings:\n  ${warnings.join("\n  ")}`);
}
