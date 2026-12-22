import { mkdirSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

import { type BenchmarkArgs, suiteArgs } from "./args.parser";
import { type BaselineFile, compareWithBaseline, type Verdict } from "./baseline.utils";
import { loadCompareBaseline, mergeRepeatBaselines, runDiscovery, saveBaseline } from "./bench.runner";
import { collectEnvironment } from "./environment.utils";
import { collectGitInfo } from "./git.utils";
import { BENCHKIT_VERSION } from "./version.constants";

/** Set for a `--profile` run; processes the suites spawn write their profiles under it (`profilerFlags`). */
export const PROFILE_DIR_ENV = "BENCHKIT_PROFILE_DIR";

export interface BenchmarkCliOptions {
	/** Directory holding the `*.bench.ts` suites. */
	suitesDir: string;
	/** Command shown in the usage line: `bun run <command>`. */
	command: string;
	/** Where `--json`, the baselines and the profiles go (default `benchmark-results`). */
	resultsDir?: string | undefined;
	/** Flags the project adds to benchkit's own; suites read them from `args.flags`. */
	extraFlags?: ReadonlySet<string> | undefined;
	/** Usage lines for those flags. */
	extraUsage?: string | undefined;
	/**
	 * Runs after the flags are parsed and before any suite is imported: isolate the environment
	 * (temporary data directories, production mode), apply simulated hardware, and so on.
	 */
	prepare?: ((args: BenchmarkArgs) => void | Promise<void>) | undefined;
	/**
	 * Runs after `prepare`. Returning true means the run was fully handled (e.g. an A/B across two
	 * checkouts) and no suite discovery happens.
	 */
	handle?: ((args: BenchmarkArgs) => boolean | Promise<boolean>) | undefined;
}

function profilerFlagsInto(dir: string): string[] {
	return ["--cpu-prof", "--cpu-prof-md", `--cpu-prof-dir=${dir}`, "--heap-prof", "--heap-prof-md", `--heap-prof-dir=${dir}`];
}

/**
 * Bun's CPU and heap profiler flags for a process a suite spawns, writing into `<profile dir>/<label>`;
 * empty outside a `--profile` run. They go before the script: `[bun, ...profilerFlags("server"), "app.ts"]`.
 * The profiles are written when the process exits, a SIGTERM shutdown included.
 */
export function profilerFlags(label: string): string[] {
	const root = process.env[PROFILE_DIR_ENV];
	if (!root) return [];

	const dir = join(root, `${label}-${Date.now()}`);
	console.log(`[benchkit] profiling ${label} → ${dir}`);

	return profilerFlagsInto(dir);
}

/**
 * `--profile`: runs the same command again under Bun's CPU and heap profilers, into one directory per
 * run — this process's profiles (in-process suites) at its root, spawned processes in subfolders.
 */
async function rerunProfiled(resultsDir: string): Promise<never> {
	const dir = resolve(resultsDir, "profiles", new Date().toISOString().replaceAll(/[:.]/g, "-"));
	mkdirSync(dir, { recursive: true });
	console.log(`[benchkit] profiling → ${dir} (timings are slower under the profiler)`);
	const profiled = Bun.spawn({
		cmd: [process.execPath, ...profilerFlagsInto(dir), ...process.argv.slice(1)],
		env: { ...process.env, [PROFILE_DIR_ENV]: dir },
		stdio: ["inherit", "inherit", "inherit"],
	});
	const exitCode = await profiled.exited;
	console.log(`[benchkit] profiles written to ${dir}`);
	process.exit(exitCode);
}

/** `--flag` alone means the default path, `--flag=path` that path. */
function outputPath(value: string | boolean | undefined, defaultPath: string): string | undefined {
	if (value === true) return defaultPath;

	return typeof value === "string" ? value : undefined;
}

/** Orchestration flags a repeat child must not inherit: it would recurse or write elsewhere. */
const REPEAT_EXCLUDED_FLAGS = new Set(["isolate", "ab-a", "ab-b", "rounds", "repeat", "profile"]);

/** Rebuilds the measurement flags for one repeat child (no artifacts, no orchestration). */
function repeatChildFlags(args: BenchmarkArgs, outPath: string): string[] {
	const flags = [
		...args.targets,
		`--duration=${args.durationMs}`,
		`--warmup=${args.warmupMs}`,
		`--concurrency=${args.concurrency.join(",")}`,
		`--iterations=${args.iterations}`,
		`--rows=${args.rows}`,
		`--size-mb=${args.sizeMb}`,
		"--repeat=1",
		`--save-baseline=${outPath}`,
	];
	if (args.arrivalRate !== undefined) flags.push(`--arrival-rate=${args.arrivalRate}`);
	if (args.only) flags.push(`--only=${args.only}`);
	if (args.scenario) flags.push(`--scenario=${args.scenario}`);
	if (args.baseUrl) flags.push(`--url=${args.baseUrl}`);
	if (args.noCache) flags.push("--no-cache");
	if (args.noDedup) flags.push("--no-dedup");
	if (args.keepServer) flags.push("--keep-server");
	if (args.strict) flags.push("--strict");
	for (const [key, value] of Object.entries(args.flags)) {
		if (REPEAT_EXCLUDED_FLAGS.has(key)) continue;
		flags.push(value === true ? `--${key}` : `--${key}=${String(value)}`);
	}

	return flags;
}

/**
 * `--repeat n`: runs the same suites in n independent processes, merges their
 * baselines (run medians per unit, per-run samples for task metrics) and saves
 * the result. Rejecting `all`/`--isolate` is deliberate: repeats of a shared-DB
 * run cannot be isolated inside one child.
 */
async function runRepeatMode(args: BenchmarkArgs, resultsDir: string): Promise<void> {
	if (args.targets.length === 0 || args.targets.includes("all")) {
		console.error("[benchkit] --repeat needs named suites (it cannot repeat `all`)");
		process.exitCode = 2;

		return;
	}
	if (args.flags.isolate !== undefined) {
		console.error("[benchkit] --repeat and --isolate cannot be combined");
		process.exitCode = 2;

		return;
	}

	const dir = join(resultsDir, "repeats", new Date().toISOString().replaceAll(/[:.]/g, "-"));
	mkdirSync(dir, { recursive: true });
	const paths: string[] = [];
	for (let index = 1; index <= args.repeat; index++) {
		const outPath = join(dir, `run-${index}.json`);
		console.log(`[benchkit] repeat ${index}/${args.repeat} → ${outPath}`);
		const child = Bun.spawn({
			cmd: [process.execPath, process.argv[1] ?? "", ...repeatChildFlags(args, outPath)],
			env: { ...process.env, BENCHKIT_REPEAT_CHILD: "1" },
			stdio: ["inherit", "inherit", "inherit"],
		});
		const code = await child.exited;
		if (code !== 0) {
			console.error(`[benchkit] repeat ${index} failed (exit ${code}); no merged baseline written`);
			process.exitCode = 1;

			return;
		}
		paths.push(outPath);
	}

	const baselines = (await Promise.all(paths.map((path) => loadCompareBaseline(path)))).filter(
		(baseline): baseline is BaselineFile => baseline !== undefined,
	);
	const entries = mergeRepeatBaselines(baselines);
	const environment = baselines[0]?.environment ?? collectEnvironment();
	const savePath = outputPath(args.saveBaseline, join(resultsDir, "baseline.json")) ?? join(resultsDir, "baseline.json");
	await saveBaseline(savePath, entries, environment, await collectGitInfo());
	console.log(`[benchkit] ${baselines.length} run(s) merged into ${savePath}`);

	if (args.compareBaseline === undefined) return;
	const comparePath = outputPath(args.compareBaseline, join(resultsDir, "baseline.json")) ?? join(resultsDir, "baseline.json");
	const baseline = await loadCompareBaseline(comparePath);
	if (!baseline) return;
	const only = args.only ? new RegExp(args.only, "i") : undefined;
	const { comparisons, missingInBaseline, missingInCurrent } = compareWithBaseline(entries, baseline.entries, { only });
	const counts: Record<Verdict, number> = { faster: 0, slower: 0, equivalent: 0, inconclusive: 0 };
	for (const comparison of comparisons) counts[comparison.verdict]++;
	console.log(
		`[benchkit] repeat comparison vs ${comparePath}: ${counts.faster} faster, ${counts.slower} slower, ${counts.equivalent} equivalent, ${counts.inconclusive} inconclusive (missing ${missingInBaseline}/${missingInCurrent})`,
	);
	if (args.strict && (counts.slower > 0 || missingInBaseline > 0 || missingInCurrent > 0)) process.exitCode = 1;
}

/**
 * The whole benchmark command line in one call: parses the flags, re-runs itself under the profiler
 * for `--profile`, runs `prepare`, then lists or runs the suites in `suitesDir`.
 *
 *   await runBenchmarkCli({ suitesDir: join(import.meta.dir, "benchmarks"), command: "benchmark" });
 */
export async function runBenchmarkCli(options: BenchmarkCliOptions): Promise<void> {
	const resultsDir = options.resultsDir ?? "benchmark-results";
	const args = suiteArgs(options.extraFlags);
	if (args.version) {
		console.log(`benchkit ${BENCHKIT_VERSION}`);

		return;
	}
	if (!args.help && args.repeat > 1 && !process.env.BENCHKIT_REPEAT_CHILD) {
		await runRepeatMode(args, resultsDir);

		return;
	}
	if (args.profile && !process.env[PROFILE_DIR_ENV]) await rerunProfiled(resultsDir);

	await options.prepare?.(args);
	// `--help` must print usage, never run the project handler (which could spawn suites).
	if (!args.help && (await options.handle?.(args))) return;

	const files = readdirSync(options.suitesDir)
		.filter((file) => file.endsWith(".bench.ts"))
		.toSorted()
		.map((file) => join(options.suitesDir, file));
	const baselinePath = join(resultsDir, "baseline.json");

	await runDiscovery({
		files,
		command: options.command,
		extraUsage: options.extraUsage,
		targets: args.targets,
		help: args.help,
		helpError: args.helpError,
		only: args.only,
		jsonPath: outputPath(args.json, join(resultsDir, "benchkit-latest.json")),
		markdownPath: outputPath(args.markdown, join(resultsDir, "benchkit-latest.md")),
		historyPath: outputPath(args.history, join(resultsDir, "history", `${new Date().toISOString().replaceAll(/[:.]/g, "-")}.jsonl`)),
		saveBaseline: outputPath(args.saveBaseline, baselinePath),
		compareBaseline: outputPath(args.compareBaseline, baselinePath),
		strict: args.strict,
		allowEnvironmentMismatch: args.allowEnvironmentMismatch,
	});
}
