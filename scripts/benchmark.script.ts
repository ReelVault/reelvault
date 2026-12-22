/**
 * `bun run benchmark <suite...> [flags]` — the one entry point of the benchmark suites
 * (scripts/benchmarks/*.bench.ts), on benchkit's command line. Without a suite it lists them;
 * `--help` lists the flags. This file adds what only ReelVault knows: an isolated data directory
 * and production mode for every run, and simulated hardware budgets (`--hardware`).
 */
import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { type BenchmarkArgs, runAb, runBenchmarkCli } from "benchkit";
import { spawnSync, which } from "bun";

process.env.NODE_ENV = "production";

interface HardwareProfile {
	readonly cores: number;
	readonly speedFactor: number;
	readonly totalMemoryKiB: number;
	/** Small boxes have no usable hardware encoder; force FFmpeg onto the CPU. */
	readonly softwareEncoding?: boolean | undefined;
}

/**
 * Simulated hosts for runs on a fast development machine. `low-end` mirrors a
 * Raspberry Pi 4 (4 slow cores, 2 GiB), `old-laptop` a dual-core 4 GiB machine,
 * and `modern` a desktop with 8 cores and 16 GiB. The server reads the values
 * from the environment, so spawned servers and in-process suites see the same
 * budgets.
 */
const LOW_END_PROFILE: HardwareProfile = { cores: 4, speedFactor: 0.35, totalMemoryKiB: 2 * 1024 * 1024, softwareEncoding: true };

const HARDWARE_PROFILES: Readonly<Record<string, HardwareProfile>> = {
	"low-end": LOW_END_PROFILE,
	rpi: LOW_END_PROFILE,
	"old-laptop": { cores: 2, speedFactor: 0.5, totalMemoryKiB: 4 * 1024 * 1024, softwareEncoding: true },
	modern: { cores: 8, speedFactor: 1.2, totalMemoryKiB: 16 * 1024 * 1024 },
};

function applyHardwareProfile(name: string | boolean | undefined): void {
	if (name === undefined) return;
	if (typeof name !== "string") throw new Error("--hardware needs a profile name");

	const profile = HARDWARE_PROFILES[name];
	if (!profile) {
		throw new Error(`Unknown --hardware profile "${name}". Use: ${Object.keys(HARDWARE_PROFILES).join(", ")}`);
	}

	process.env.REELVAULT_BENCH_CORES = String(profile.cores);
	process.env.REELVAULT_BENCH_SPEED_FACTOR = String(profile.speedFactor);
	process.env.REELVAULT_BENCH_TOTAL_MEMORY_KIB = String(profile.totalMemoryKiB);
	if (profile.softwareEncoding) process.env.REELVAULT_BENCH_FORCE_SOFTWARE = "true";
	else delete process.env.REELVAULT_BENCH_FORCE_SOFTWARE;

	const cpuCount = Math.min(profile.cores, availableParallelism());
	const cpuList = Array.from({ length: cpuCount }, (_, index) => index).join(",");
	let affinity = "";
	if (cpuCount < availableParallelism() && process.platform === "linux" && which("taskset")) {
		const probe = spawnSync({ cmd: ["taskset", "-c", cpuList, "true"], stdout: "ignore", stderr: "ignore" });
		if (probe.exitCode === 0) {
			process.env.REELVAULT_BENCH_CPU_AFFINITY = cpuList;
			affinity = `, server pinned to CPUs ${cpuList}`;
		}
	}

	console.log(
		`[benchmark] hardware simulation: ${name} (${profile.cores} cores, speed factor ${profile.speedFactor}, ${Math.round(profile.totalMemoryKiB / 1024)} MiB RAM${affinity}; budgets simulated, wall-clock still depends on host core speed)`,
	);
}

/**
 * Isolates the run from the developer's real data directory. The module-level `databaseFactory`
 * reads ROOT_DIR/DB_FILE_NAME at import time, so this runs before any suite (and therefore the
 * database) is loaded — and every `@/` module is imported dynamically here: a static import would
 * evaluate the environment first and silently point the run at `.env` (real data, development mode).
 * Spawned servers get their own ROOT_DIR.
 */
async function isolateRun(args: BenchmarkArgs): Promise<void> {
	const benchmarkRoot = mkdtempSync(join(tmpdir(), "reelvault-benchmark-"));
	process.env.ROOT_DIR = benchmarkRoot;

	// Applied before env.config is first evaluated, so this process and every spawned server see them.
	applyHardwareProfile(args.flags.hardware);
	if (args.noCache) process.env.REELVAULT_BENCH_DISABLE_CACHES = "true";
	if (args.noDedup) process.env.REELVAULT_BENCH_DISABLE_DEDUP = "true";
	const traceMs = args.flags["query-trace-ms"];
	if (traceMs !== undefined) {
		process.env.REELVAULT_BENCH_QUERY_TRACE_MS = traceMs === true ? "0" : String(traceMs);
		process.env.REELVAULT_BENCH_QUERY_TRACE_FILE ??= join(process.cwd(), "benchmark-results", "query-trace.jsonl");
	}
	if (args.flags["pause-background"] !== undefined) process.env.REELVAULT_BENCH_PAUSE_BACKGROUND = "true";

	const { removeTreeSync } = await import("@/utils/filesystem/directory.utils");
	process.on("exit", () => {
		removeTreeSync(benchmarkRoot);
	});

	// Fail loudly when some import captured the environment before isolation ran: the run would
	// otherwise migrate, seed and measure the real database.
	const { env } = await import("@/config/env.config");
	if (env.ROOT_DIR !== benchmarkRoot) {
		throw new Error(`[benchmark] ROOT_DIR was captured as "${env.ROOT_DIR}" instead of "${benchmarkRoot}"`);
	}
	if (env.NODE_ENV !== "production") {
		throw new Error(`[benchmark] NODE_ENV was captured as "${env.NODE_ENV}" instead of "production"`);
	}
}

const SUITES_DIR = join(import.meta.dir, "benchmarks");

/** `--quick` active unless explicitly `=false`; the flag may arrive as a string from extraFlags. */
function isQuick(args: BenchmarkArgs): boolean {
	const value = args.flags.quick;

	return value !== undefined && value !== false && value !== "false";
}

/** Every suite file, or only the ones `all` selects (opt-in suites skipped unless explicitly named). */
function suiteStems(includeOptIn: boolean): string[] {
	return readdirSync(SUITES_DIR)
		.filter((file) => file.endsWith(".bench.ts"))
		.filter((file) => includeOptIn || !/optIn:\s*true/.test(readFileSync(join(SUITES_DIR, file), "utf8")))
		.map((file) => file.replace(/\.bench\.ts$/, ""))
		.toSorted();
}

function allSuiteStems(): string[] {
	return suiteStems(true);
}

/** What `all` means: the same set the runner selects, i.e. without opt-in suites. */
function defaultSuiteStems(): string[] {
	return suiteStems(false);
}

/**
 * `--ab-a <dir> --ab-b <dir> [--rounds n]`: interleaved A/B across two checkouts.
 * Each side runs the same argv in its own tree, so the two versions share every
 * time window and drift hits both alike.
 */
async function runAbMode(args: BenchmarkArgs): Promise<boolean> {
	const a = args.flags["ab-a"];
	const b = args.flags["ab-b"];
	if (typeof a !== "string" || typeof b !== "string") return false;

	const rounds = Number(args.flags.rounds ?? 5);
	const suites = args.targets.length === 0 || args.targets.includes("all") ? defaultSuiteStems() : args.targets;
	const report = await runAb({
		sides: [
			{ name: "a", cwd: resolve(a) },
			{ name: "b", cwd: resolve(b) },
		],
		suites,
		rounds: Number.isInteger(rounds) && rounds > 0 ? rounds : 5,
		command: ({ suite, outPath }) => [
			process.execPath,
			"scripts/benchmark.script.ts",
			suite,
			`--save-baseline=${outPath}`,
			`--duration=${args.durationMs}`,
			`--warmup=${args.warmupMs}`,
			`--concurrency=${args.concurrency.join(",")}`,
			`--iterations=${args.iterations}`,
			`--rows=${args.rows}`,
			...(args.arrivalRate === undefined ? [] : [`--arrival-rate=${args.arrivalRate}`]),
		],
		resultsDir: join(process.cwd(), "benchmark-results", "ab"),
	});
	const incomplete = report.failedSuites.length > 0 || report.missing.onlyInA > 0 || report.missing.onlyInB > 0;
	if (args.strict && (incomplete || report.units.some((unit) => unit.verdict === "slower"))) process.exitCode = 1;

	return true;
}

/**
 * `--isolate`: reruns every suite in its own child process (fresh module state,
 * fresh benchmark database) and merges the baselines, so suites that share a
 * global database can never seed it twice in one run.
 */
async function runIsolatedMode(args: BenchmarkArgs): Promise<boolean> {
	// `all` is isolated by default (shared-DB suites cannot seed one process twice);
	// an explicit `--isolate=false` still opts out.
	const isolateOff = args.flags.isolate === "false" || args.flags.isolate === false;
	const isolateRequested = args.flags.isolate !== undefined && !isolateOff ? true : args.targets.includes("all");
	if (!isolateRequested || isolateOff || process.env.BENCHKIT_ISOLATED_CHILD === "1") return false;

	const suites = args.targets.length === 0 || args.targets.includes("all") ? defaultSuiteStems() : args.targets;
	for (const suite of suites) {
		const outPath = join(process.cwd(), "benchmark-results", "isolated", `${suite}.json`);
		// Compare against the baseline this suite wrote last time, not the default path
		// that isolated mode never writes.
		const compare =
			args.compareBaseline === undefined
				? []
				: [args.compareBaseline === true ? `--compare-baseline=${outPath}` : `--compare-baseline=${args.compareBaseline}`];
		const child = Bun.spawn({
			cmd: [
				process.execPath,
				"scripts/benchmark.script.ts",
				suite,
				`--save-baseline=${outPath}`,
				`--duration=${args.durationMs}`,
				`--warmup=${args.warmupMs}`,
				`--concurrency=${args.concurrency.join(",")}`,
				`--iterations=${args.iterations}`,
				`--rows=${args.rows}`,
				...(args.arrivalRate === undefined ? [] : [`--arrival-rate=${args.arrivalRate}`]),
				...(isQuick(args) ? ["--quick"] : []),
				...compare,
			],
			cwd: process.cwd(),
			env: { ...process.env, BENCHKIT_ISOLATED_CHILD: "1" },
			stdio: ["inherit", "inherit", "inherit"],
		});
		const exitCode = await child.exited;
		console.log(`[bench] isolated ${suite}: ${exitCode === 0 ? "ok" : `FAILED (exit ${exitCode})`}`);
		if (exitCode !== 0) process.exitCode = 1;
	}

	console.log(`\n[bench] per-suite baselines under ${join(process.cwd(), "benchmark-results", "isolated")}`);

	return true;
}

/** Row counts of the scale matrix; `--rows=0` covers the empty catalog manually. */
const SCALE_SIZES = [1_000, 10_000, 100_000] as const;

/**
 * `--scale-matrix`: reruns the named suites once per row count, each in its own
 * process with its own baseline, so a regression that only appears at scale is
 * not averaged away by the 5k default.
 */
async function runScaleMatrix(args: BenchmarkArgs): Promise<boolean> {
	if (args.flags["scale-matrix"] === undefined || args.flags["scale-matrix"] === "false") return false;
	if (args.targets.length === 0 || args.targets.includes("all")) {
		console.error("[bench] --scale-matrix needs named suites (it cannot scale `all`)");
		process.exitCode = 2;

		return true;
	}

	const root = join(process.cwd(), "benchmark-results", "scale");
	for (const rows of SCALE_SIZES) {
		for (const suite of args.targets) {
			const outPath = join(root, String(rows), `${suite}.json`);
			console.log(`[bench] scale ${suite} @ ${rows} rows → ${outPath}`);
			const child = Bun.spawn({
				cmd: [
					process.execPath,
					"scripts/benchmark.script.ts",
					suite,
					`--rows=${rows}`,
					`--save-baseline=${outPath}`,
					"--scale-matrix=false",
					`--duration=${args.durationMs}`,
					`--warmup=${args.warmupMs}`,
					`--concurrency=${args.concurrency.join(",")}`,
					`--iterations=${args.iterations}`,
					...(isQuick(args) ? ["--quick"] : []),
				],
				cwd: process.cwd(),
				env: { ...process.env },
				stdio: ["inherit", "inherit", "inherit"],
			});
			const exitCode = await child.exited;
			console.log(`[bench] scale ${rows} rows ${suite}: ${exitCode === 0 ? "ok" : `FAILED (exit ${exitCode})`}`);
			if (exitCode !== 0) process.exitCode = 1;
		}
	}

	console.log(`\n[bench] per-size baselines under ${root}`);

	return true;
}

await runBenchmarkCli({
	suitesDir: SUITES_DIR,
	command: "benchmark",
	extraFlags: new Set(["hardware", "query-trace-ms", "pause-background", "ab-a", "ab-b", "rounds", "isolate", "quick", "scale-matrix"]),
	extraUsage: `  --hardware <profile>   simulate a host: ${Object.keys(HARDWARE_PROFILES).join(", ")} (low-end = Raspberry Pi 4)
  --query-trace-ms=<n>   log every SQLite statement at/above n ms with its async scope (diagnostic; slows the run)
  --pause-background=true  seed benchmark servers with worker polling and the library watcher paused
  --ab-a <dir> --ab-b <dir> [--rounds n]  interleaved A/B of every suite between two checkouts (default 5 rounds)
  --isolate              run every suite in its own process (fresh database and module state; default for \`all\`)
  --quick                the fast scenario subset and low concurrency levels (default for \`all\`)
  --scale-matrix         rerun the named suites at 1k/10k/100k rows, one baseline per size`,
	prepare: isolateRun,
	handle: async (args) => {
		// A full `all` run defaults to the fast subset; `--quick=false` opts out.
		if (args.targets.includes("all") && args.flags.quick === undefined) args.flags.quick = true;

		return (await runAbMode(args)) || (await runScaleMatrix(args)) || (await runIsolatedMode(args));
	},
});
