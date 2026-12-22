export interface BenchmarkArgs {
	/** Suites to run, in order (`bun run benchmark http database`); `all` runs every suite. */
	targets: string[];
	/** Base URL of an already-running server. When set, no server is spawned. */
	baseUrl?: string;
	/** Comma-separated concurrency levels, e.g. "1,10,50,100". */
	concurrency: number[];
	/** Duration of each load scenario in ms. */
	durationMs: number;
	/** Warmup duration before measurements start, in ms. */
	warmupMs: number;
	/** Requests per second for open-loop load; absent means closed loop. */
	arrivalRate?: number | undefined;
	/** Independent process runs whose medians become the saved baseline (default 1). */
	repeat: number;
	/** Iterations for micro-benchmarks. */
	iterations: number;
	/** Rows seeded into the benchmark database. */
	rows: number;
	/** Upload payload size in MB. */
	sizeMb: number;
	/** Only run load scenarios whose name contains this substring. */
	scenario?: string | undefined;
	/** Keep the spawned server alive after the run (for debugging). */
	keepServer: boolean;
	/** Send `Cache-Control: no-cache` so responses bypass the server-side body cache (cold path). */
	noCache: boolean;
	/** Run with in-flight request/load coalescing off (every concurrent request does its own work). */
	noDedup: boolean;
	/** Write CPU and heap profiles of the benchmark process and every spawned server. */
	profile: boolean;
	/** Write machine-readable results here; `true` means the runner's default path (`--json[=path]`). */
	json?: string | boolean | undefined;
	/** Write the human-readable Markdown report here (`--markdown[=path]`). */
	markdown?: string | boolean | undefined;
	/** Append one JSONL history line per unit here (`--history[=path]`). */
	history?: string | boolean | undefined;
	/** Only run units whose name matches this regex (`--only`, case-insensitive). */
	only?: string | undefined;
	/** Save raw bench samples as a baseline; `true` means the default path (`--save-baseline[=path]`). */
	saveBaseline?: string | boolean | undefined;
	/** Compare against a saved baseline and print verdicts (`--compare-baseline[=path]`). */
	compareBaseline?: string | boolean | undefined;
	/** Fail the run when a task/compare reports a failure or a unit regressed (`--strict`). */
	strict: boolean;
	/** Compare against a baseline recorded on another host/Bun version anyway (`--allow-environment-mismatch`). */
	allowEnvironmentMismatch: boolean;
	/** Extra flags accepted via `extraFlags`, recorded as `true` (no value) or their string value. */
	flags: Record<string, string | boolean>;
	/** Show usage. */
	help: boolean;
	/** Help was triggered by an invalid or unknown flag — a usage error, not a request: the run must exit non-zero. */
	helpError: boolean;
	/** Print the benchkit version and exit. */
	version: boolean;
}

export const DEFAULT_CONCURRENCY_STEPS = [1, 10, 50, 100];

export const DEFAULT_DURATION_MS = 10_000;

export const DEFAULT_WARMUP_MS = 2_000;

export const DEFAULT_ITERATIONS = 100;

export const DEFAULT_SEED_ROWS = 5_000;

export const DEFAULT_UPLOAD_SIZE_MB = 25;

const TRAILING_SLASH_REGEX = /\/$/;

/**
 * `boolean`: `--flag` or `--flag=true|false`, never consumes the next token.
 * `optional`: `--flag` (means the default path) or `--flag=<path>`.
 * `value`: `--flag <value>` or `--flag=<value>`; a missing or invalid value is a usage error.
 */
type FlagKind = "boolean" | "optional" | "value";

interface FlagDefinition {
	readonly kind: FlagKind;
	/** Applies a validated value; returns an error message (or null) instead of mutating on invalid input. */
	readonly apply: (args: BenchmarkArgs, value: string | undefined) => string | null;
	/** One help line; the usage printer is generated from this table so help and behavior cannot drift. */
	readonly usage?: string;
}

function booleanValue(value: string | undefined): boolean | undefined {
	if (value === undefined || value === "true") return true;
	if (value === "false") return false;

	return undefined;
}

function positiveInteger(value: string | undefined): number | undefined {
	const parsed = Number.parseInt(value ?? "", 10);

	return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/** A row count may legitimately be zero: the empty-catalog case of the scale matrix. */
function nonNegativeInteger(value: string | undefined): number | undefined {
	const parsed = Number.parseInt(value ?? "", 10);

	return Number.isInteger(parsed) && parsed >= 0 ? parsed : undefined;
}

function parseConcurrency(value: string): number[] | undefined {
	const parts = value.split(",").map((part) => Number.parseInt(part.trim(), 10));
	if (parts.length === 0 || parts.some((part) => !Number.isInteger(part) || part <= 0)) return undefined;

	return parts;
}

function applyBoolean(
	args: BenchmarkArgs,
	key: "help" | "strict" | "keepServer" | "noCache" | "noDedup" | "profile" | "allowEnvironmentMismatch" | "version",
	value: string | undefined,
): string | null {
	const parsed = booleanValue(value);
	if (parsed === undefined) return `--${key} expects true or false`;

	args[key] = parsed;

	return null;
}

function applyOptionalPath(
	args: BenchmarkArgs,
	key: "json" | "markdown" | "history" | "saveBaseline" | "compareBaseline",
	flag: string,
	value: string | undefined,
): string | null {
	if (value === "") return `--${flag} needs a path (or drop the =)`;
	args[key] = value ?? true;

	return null;
}

function applyPositive(
	args: BenchmarkArgs,
	key: "durationMs" | "warmupMs" | "iterations" | "rows" | "sizeMb" | "arrivalRate" | "repeat",
	flag: string,
	value: string | undefined,
): string | null {
	const parsed = positiveInteger(value);
	if (parsed === undefined) return `--${flag} expects a positive integer, got "${value ?? ""}"`;

	args[key] = parsed;

	return null;
}

/** Every flag the core parser knows, in help order. */
const CORE_FLAGS: Readonly<Record<string, FlagDefinition>> = {
	help: { kind: "boolean", apply: (args, value) => applyBoolean(args, "help", value), usage: "  --help                 show this help" },
	version: {
		kind: "boolean",
		apply: (args, value) => applyBoolean(args, "version", value),
		usage: "  --version              print the benchkit version",
	},
	only: {
		kind: "value",
		apply: (args, value) => {
			args.only = value;

			return null;
		},
		usage: "  --only <regex>         only run units (bench/compare/task) whose name matches (case-insensitive)",
	},
	scenario: {
		kind: "value",
		apply: (args, value) => {
			args.scenario = value;

			return null;
		},
		usage: "  --scenario <substr>    only run load scenarios whose name contains this substring",
	},
	rows: {
		kind: "value",
		apply: (args, value) => {
			const parsed = nonNegativeInteger(value);
			if (parsed === undefined) return `--rows expects a non-negative integer, got "${value ?? ""}"`;
			args.rows = parsed;

			return null;
		},
		usage: `  --rows <n>             rows the suites seed (default: ${DEFAULT_SEED_ROWS}; 0 = empty catalog)`,
	},
	concurrency: {
		kind: "value",
		apply: (args, value) => {
			const parsed = parseConcurrency(value ?? "");
			if (!parsed) return `--concurrency expects a comma-separated list of positive integers, got "${value ?? ""}"`;
			args.concurrency = parsed;

			return null;
		},
		usage: `  --concurrency <list>   comma-separated concurrency levels (default: ${DEFAULT_CONCURRENCY_STEPS.join(",")})`,
	},
	duration: {
		kind: "value",
		apply: (args, value) => applyPositive(args, "durationMs", "duration", value),
		usage: `  --duration <ms>        per-scenario duration (default: ${DEFAULT_DURATION_MS})`,
	},
	"arrival-rate": {
		kind: "value",
		apply: (args, value) => applyPositive(args, "arrivalRate", "arrival-rate", value),
		usage: "  --arrival-rate <n>     open-loop load at n requests/second (default: closed loop)",
	},
	repeat: {
		kind: "value",
		apply: (args, value) => applyPositive(args, "repeat", "repeat", value),
		usage: "  --repeat <n>           run n independent processes and save their run medians into the baseline (default 1)",
	},
	warmup: {
		kind: "value",
		apply: (args, value) => applyPositive(args, "warmupMs", "warmup", value),
		usage: `  --warmup <ms>          warmup duration (default: ${DEFAULT_WARMUP_MS})`,
	},
	iterations: {
		kind: "value",
		apply: (args, value) => applyPositive(args, "iterations", "iterations", value),
		usage: `  --iterations <n>       micro-benchmark iterations (default: ${DEFAULT_ITERATIONS})`,
	},
	"size-mb": {
		kind: "value",
		apply: (args, value) => applyPositive(args, "sizeMb", "size-mb", value),
		usage: `  --size-mb <n>          upload payload size in MB (default: ${DEFAULT_UPLOAD_SIZE_MB})`,
	},
	url: {
		kind: "value",
		apply: (args, value) => {
			if (!value) return "--url needs a URL";
			args.baseUrl = value.replace(TRAILING_SLASH_REGEX, "");

			return null;
		},
		usage: "  --url <url>            target an already-running server (default: spawn a managed one)",
	},
	"keep-server": {
		kind: "boolean",
		apply: (args, value) => applyBoolean(args, "keepServer", value),
		usage: "  --keep-server          leave the spawned server running after the run",
	},
	"no-cache": {
		kind: "boolean",
		apply: (args, value) => applyBoolean(args, "noCache", value),
		usage: "  --no-cache             ask the suites for the cold path (no response caches)",
	},
	"no-dedup": {
		kind: "boolean",
		apply: (args, value) => applyBoolean(args, "noDedup", value),
		usage: "  --no-dedup             ask the suites to turn off request coalescing (worst-case concurrent work)",
	},
	profile: {
		kind: "boolean",
		apply: (args, value) => applyBoolean(args, "profile", value),
		usage: "  --profile              write CPU and heap profiles (.cpuprofile + .md) of the run and the processes it spawns",
	},
	"save-baseline": {
		kind: "optional",
		apply: (args, value) => applyOptionalPath(args, "saveBaseline", "save-baseline", value),
		usage: "  --save-baseline[=path] save raw samples and task metrics (default: benchmark-results/baseline.json)",
	},
	"compare-baseline": {
		kind: "optional",
		apply: (args, value) => applyOptionalPath(args, "compareBaseline", "compare-baseline", value),
		usage:
			"  --compare-baseline[=path]\n                         compare against a baseline: faster / slower / equivalent / inconclusive per unit",
	},
	json: {
		kind: "optional",
		apply: (args, value) => applyOptionalPath(args, "json", "json", value),
		usage: "  --json[=path]          write machine-readable results (default: benchmark-results/benchkit-latest.json)",
	},
	markdown: {
		kind: "optional",
		apply: (args, value) => applyOptionalPath(args, "markdown", "markdown", value),
		usage: "  --markdown[=path]      write the Markdown report (default: benchmark-results/benchkit-latest.md)",
	},
	history: {
		kind: "optional",
		apply: (args, value) => applyOptionalPath(args, "history", "history", value),
		usage: "  --history[=path]       append JSONL history, one line per unit (default: benchmark-results/history/<timestamp>.jsonl)",
	},
	strict: {
		kind: "boolean",
		apply: (args, value) => applyBoolean(args, "strict", value),
		usage: "  --strict               exit non-zero when a unit reports a failure or regressed vs the baseline",
	},
	"allow-environment-mismatch": {
		kind: "boolean",
		apply: (args, value) => applyBoolean(args, "allowEnvironmentMismatch", value),
		usage:
			"  --allow-environment-mismatch\n                         compare even when the baseline was recorded on another host or Bun version",
	},
};

export function printUsage(scriptName: string, extra = ""): void {
	const lines = Object.values(CORE_FLAGS).flatMap((definition) => (definition.usage ? [definition.usage] : []));
	console.log(`Usage: bun run ${scriptName} <suite...> [flags]
  suite...               one or more suites, run in order ("all" runs every suite)
${lines.join("\n")}${extra}`);
}

export function parseBenchmarkArgs(extraFlags: ReadonlySet<string> = new Set()): BenchmarkArgs {
	const args: BenchmarkArgs = {
		targets: [],
		concurrency: DEFAULT_CONCURRENCY_STEPS,
		durationMs: DEFAULT_DURATION_MS,
		warmupMs: DEFAULT_WARMUP_MS,
		iterations: DEFAULT_ITERATIONS,
		rows: DEFAULT_SEED_ROWS,
		repeat: 1,
		sizeMb: DEFAULT_UPLOAD_SIZE_MB,
		keepServer: false,
		noCache: false,
		noDedup: false,
		profile: false,
		strict: false,
		allowEnvironmentMismatch: false,
		flags: {},
		help: false,
		helpError: false,
		version: false,
	};

	const fail = (message: string): void => {
		console.error(`[benchkit] ${message}`);
		args.help = true;
		args.helpError = true;
	};

	const argv = process.argv.slice(2);
	for (let index = 0; index < argv.length; index++) {
		const token = argv[index] ?? "";
		if (!token.startsWith("--")) {
			if (token) args.targets.push(token);
			continue;
		}

		const body = token.slice(2);
		const separatorIndex = body.indexOf("=");
		const key = separatorIndex === -1 ? body : body.slice(0, separatorIndex);
		const inlineValue = separatorIndex === -1 ? undefined : body.slice(separatorIndex + 1);
		const definition = CORE_FLAGS[key];
		if (definition) {
			let value = inlineValue;
			if (definition.kind === "value" && value === undefined) {
				const next = argv[index + 1];
				// `--only --strict` must not swallow the next flag as the regex.
				if (next !== undefined && !next.startsWith("--")) {
					value = next;
					index++;
				}
			}

			if (definition.kind === "value" && value === undefined) {
				fail(`--${key} needs a value`);
				continue;
			}

			const error = definition.apply(args, value);
			if (error !== null) fail(error);
			continue;
		}

		if (extraFlags.has(key)) {
			args.flags[key] = inlineValue ?? (argv[index + 1]?.startsWith("--") ? true : (argv[++index] ?? true));
			continue;
		}

		fail(`Unknown flag: --${key}`);
	}

	return args;
}

let suiteArgsCache: BenchmarkArgs | undefined;

/**
 * Process-wide memoized args: the bootstrap and every bench file share ONE
 * parse, so per-file re-parsing cannot double-warn or disagree about help.
 */
export function suiteArgs(extraFlags?: ReadonlySet<string>): BenchmarkArgs {
	suiteArgsCache ??= parseBenchmarkArgs(extraFlags);

	return suiteArgsCache;
}
