/**
 * Public API of benchkit. Everything below is a supported surface; runner
 * internals (unit collection, fixture cells, CLI defaults) stay private to the
 * package so they can change without a deprecation cycle.
 */

// ── CLI and entry point ────────────────────────────────────────────────────────
export {
	type BenchmarkArgs,
	DEFAULT_CONCURRENCY_STEPS,
	DEFAULT_DURATION_MS,
	DEFAULT_ITERATIONS,
	DEFAULT_SEED_ROWS,
	DEFAULT_UPLOAD_SIZE_MB,
	DEFAULT_WARMUP_MS,
	parseBenchmarkArgs,
	printUsage,
	suiteArgs,
} from "./args.parser";
export { type BenchmarkCliOptions, profilerFlags, runBenchmarkCli } from "./cli.runner";

// ── Suite authoring ───────────────────────────────────────────────────────────
export {
	bench,
	type BenchOptions,
	compare,
	type CompareConfig,
	fixture,
	type Fixture,
	type FixtureHooks,
	group,
	task,
} from "./bench.registry";

// ── Discovery and the JSON artifact ───────────────────────────────────────────
export {
	compileOnlyFilter,
	type DiscoveryOptions,
	historyLines,
	loadCompareBaseline,
	renderMarkdownReport,
	runDiscovery,
	type RunnerJson,
	selectSuites,
	type SuiteFile,
} from "./bench.runner";

// ── Micro timings ─────────────────────────────────────────────────────────────
export {
	benchmark,
	benchmarkAsync,
	measure,
	measureAsync,
	type MicroBenchmarkResult,
	type MicroOptions,
	printMicroResults,
} from "./micro.utils";

// ── Variant A/B ───────────────────────────────────────────────────────────────
export {
	type AbVariant,
	type CompareOptions,
	type CompareOutcome,
	compareVariants,
	type CompareVariantResult,
	printAbResult,
} from "./compare.utils";

// ── HTTP load ─────────────────────────────────────────────────────────────────
export {
	type HttpScenarioOptions,
	type HttpScenarioResult,
	type HttpScenarioRun,
	httpScenarioMetrics,
	jsonRequest,
	type NamedScenario,
	printHttpResults,
	type RequestFactory,
	type RequestScenarioOptions,
	runHttpScenario,
	runRequestScenario,
	runScenarioMatrix,
	type ScenarioEntryOptions,
	type ScenarioMatrixEntry,
	type ScenarioMatrixOptions,
	type ScenarioResultInput,
	type ScenarioWork,
	stringField,
	toScenarioEntries,
	toScenarioResult,
} from "./scenario.utils";
export {
	identityIndexFor,
	type LoadSample,
	type LoadWindowOptions,
	type LoadWindowResult,
	parseSegments,
	runLoadWindow,
	subnetIp,
	weightedMix,
} from "./load.utils";

// ── Metrics, statistics and reporting ─────────────────────────────────────────
export { type LatencyStats, percentile, summarizeLatencies } from "./latency.utils";
export { isTaskMetrics, metric, metricsOf, type TaskMetric, type TaskMetrics } from "./metrics.utils";
export { fmtMb, fmtMs, latencyCells, mbPerSecond, printTable } from "./report.utils";
export { Recorder } from "./task.recorder";
export { type GrowthVerdict, growthVerdict, levelsOff, linearSlope } from "./trend.utils";

// ── Process resources ────────────────────────────────────────────────────────
export {
	type CpuSummary,
	type EventLoopLagSummary,
	perRequestResources,
	type ProcessSample,
	readProcessRssBytes,
	type RequestResourceMetrics,
	type RssSummary,
	startCpuSampler,
	startEventLoopLagSampler,
	startProcessSampler,
	startRssSampler,
} from "./rss.utils";
export { type HealthOptions, type ManagedProcess, type ManagedProcessOptions, spawnManagedProcess, waitForHealth } from "./process.utils";

// ── Baselines and environment ────────────────────────────────────────────────
export {
	type BaselineCompareOptions,
	type BaselineComparison,
	type BaselineEntry,
	type BaselineFile,
	type BenchBaselineEntry,
	benjaminiHochberg,
	bootstrapMedianDeltaCi,
	compareBaselineEntry,
	compareTaskMetrics,
	compareWithBaseline,
	DEFAULT_MIN_DELTA_PERCENT,
	DEFAULT_TASK_MIN_DELTA_PERCENT,
	mannWhitneyZ,
	MIN_SAMPLES_FOR_VERDICT,
	normalizeBaselineFile,
	relativeDeltaPercent,
	type TaskBaselineEntry,
	twoSidedPValue,
	type Verdict,
} from "./baseline.utils";
export { collectEnvironment, describeEnvironment, type EnvironmentFingerprint, environmentMismatches } from "./environment.utils";
export { collectGitInfo, describeGit, type GitInfo } from "./git.utils";
export { type HistoryEntry, type HistorySummary, parseHistoryLines, summarizeHistory } from "./history.utils";

// ── Cross-checkout A/B ───────────────────────────────────────────────────────
export {
	type AbOptions,
	type AbReport,
	type AbRunContext,
	type AbSide,
	type AbUnitResult,
	aggregateAbRounds,
	renderAbReport,
	type RoundBaseline,
	runAb,
} from "./ab.runner";
