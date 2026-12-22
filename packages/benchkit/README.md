# benchkit

Benchmarks for Bun projects: micro timings, interleaved A/B comparisons with an equivalence check,
closed-loop HTTP load, baselines with significance verdicts, process RSS/CPU sampling, leak-trend
checks and CPU/heap profiling — behind one command line. Developed inside ReelVault and meant to
ship as its own package.

**Bun-first, no `@/` imports** — that is the package's hard boundary. Everything that knows a
project's schema, routes or seed data stays in the project (ReelVault: `scripts/benchmarks/lib/`).

## Setup

A project needs a folder of `*.bench.ts` suites and a small entry script:

```ts
// scripts/benchmark.script.ts — run as `bun run benchmark <suite...>`
import { join } from "node:path";

import { runBenchmarkCli } from "benchkit";

await runBenchmarkCli({
	suitesDir: join(import.meta.dir, "benchmarks"),
	command: "benchmark",
	// Optional: runs before any suite is imported — point the app at a temporary data directory,
	// force production mode, apply flags of your own (`extraFlags`, `extraUsage`).
	prepare: async (args) => {},
});
```

ReelVault's `scripts/benchmark.script.ts` uses `prepare` to isolate every run in its own data
directory and to simulate smaller hosts (`--hardware low-end`).

## Running

```bash
bun run benchmark                                   # list the suites with their descriptions
bun run benchmark matching database                 # several suites, in the order given
bun run benchmark all                               # every suite: isolated processes, quick scenario subset
bun run benchmark micro --only diacritics           # only units whose name matches (regex, case-insensitive)
bun run benchmark http --concurrency 8 --duration 3000 --rows 20000
bun run benchmark http --arrival-rate 200        # open-loop: response time from the intended schedule
bun run benchmark query-count query-plan --strict   # the deterministic audits (CI runs these)
bun run benchmark http --profile                    # CPU + heap profiles of the run and of every spawned server
bun run benchmark --help                            # every flag
bun run benchmark --version                         # the benchkit version
```

Project-specific flags (`--hardware`, `--ab-a/--ab-b`, `--isolate`, `--quick`, ...) are declared by
the entry script through `extraFlags`; ReelVault's live in `scripts/benchmark.script.ts`.

### Before/after a change

```bash
bun run benchmark matching database --save-baseline        # benchmark-results/baseline.json
bun run benchmark matching --repeat 5 --save-baseline      # 5 processes, run medians saved
# ...change the code...
bun run benchmark matching database --compare-baseline --strict
```

Every bench unit gets a verdict: **faster / slower / equivalent / inconclusive** — a bootstrap 95%
confidence interval of the median delta, Mann-Whitney U on the raw samples, a practical threshold
(3% micro, 20% task metrics) and a Benjamini-Hochberg correction across the whole run. `equivalent`
means the whole interval sits inside the practical threshold (a TOST-style equivalence claim);
`inconclusive` means the interval is too wide or the corrected p-value too large — a power limit,
not a pass. Each row prints the MDE, so an underpowered comparison is visible instead of looking
like "no change". Task metrics (`data.metrics`: throughput, p95, p99, error rate, RSS, CPU) are one
number per run unless the task reports `samples`; a single number below the threshold is
`inconclusive`, not equivalent. With `--strict` a "slower" verdict, a failed task, a failed
equality check or a unit missing on either side exits 1.

Baselines are `benchkit-baseline/v2`: they carry the environment fingerprint (CPU, cores, RAM, Bun
version, governor, load) and a comparison against a baseline from another host/Bun version is
refused unless `--allow-environment-mismatch`. Saving merges into an existing baseline at the same
path (same environment) instead of dropping the other suites, so `--only <regex> --save-baseline`
no longer replaces a full baseline with a filtered subset. A failed task contributes no metrics.
There is one current schema and no backward compatibility: a stale baseline is regenerated.
Baselines, JSON artifacts and profiles are local files under `benchmark-results/` (gitignored) and
are never committed or published.

`--repeat <n>` runs the same suites in n independent processes and saves their run medians
(`runMedians` per bench unit, one sample per run for task metrics). A comparison uses those medians
once both sides have at least 3 runs — samples inside one run share its JIT, thermal and load state
— with an exact Mann–Whitney permutation for small run sets. Three runs can prove equivalence but
never a difference (the smallest achievable p is 0.1).

### Cross-version A/B

`runAb` interleaves two checkouts: every round runs each suite on side A and side B, alternating
which goes first, and the saved baselines aggregate into one report (`ab-report.md` + `.json`).
Drift hits both sides alike because they share each time window.

```ts
await runAb({
	sides: [
		{ name: "1.6.1", cwd: "/path/to/v1.6.1" },
		{ name: "1.7.0", cwd: "/path/to/main" },
	],
	suites: ["repositories", "database", "http"],
	rounds: 5,
	// The child must write a baseline JSON to outPath; each side runs its own code.
	command: ({ suite, outPath }) => [process.execPath, "scripts/benchmark.script.ts", suite, `--save-baseline=${outPath}`],
});
```

ReelVault exposes it as `bun run bench --ab-a <dir> --ab-b <dir> [--rounds n] [suites...]`.

### Investigating

- `--profile` writes Bun's `.cpuprofile` (open in Chrome DevTools) plus a grep-friendly `.md` CPU
  and heap summary to `benchmark-results/profiles/<timestamp>/`: the benchmark process at the root
  (in-process suites), and one folder per process a suite spawns with `profilerFlags(label)` in its
  command (ReelVault's HTTP servers). Profiling slows the run; read its timings as relative.
- `--keep-server` leaves the spawned server running (its data directory and `server.log` are printed).
- `--json[=path]` writes every result, task data included (`benchmark-results/benchkit-latest.json`).
- `--no-cache` / `--no-dedup` measure the cold path and the worst case without request coalescing.

## For AI agents

Everything an agent needs is machine-readable or grep-friendly:

- `bun run benchmark` lists the suites with one-line descriptions; `--help` lists every flag.
- `--only <regex>` narrows a run to the units that matter; a pattern matching nothing exits 1.
- `--json=<path>` writes every result (`schema: "benchkit/v1"`): per bench `stats` (count, mean,
  p50/p95/p99/max) and its baseline `verdict`, per compare the variants' ns/op and the winner, per
  task its `ok` and `data`. With `--compare-baseline` the artifact also carries the full comparison
  evidence (`comparison.units`: delta, CI, MDE, raw and adjusted p-value per unit) plus the missing counts.
- `--save-baseline` then `--compare-baseline --strict` answers "did my change make it slower?" with a
  verdict per unit and an exit code.
- `--profile` writes `.md` CPU and heap profiles: hot functions by self and total time with source
  locations, ready to read without a viewer.

## Writing a suite

A suite is one file, `scripts/benchmarks/<name>.bench.ts`. Importing it registers its units; the
runner executes them. The `meta.description` is what the suite list shows; `meta.optIn = true`
keeps a heavy or environment-dependent suite out of `all` (it still runs by name), and
`meta.audit = true` marks a suite that prints evidence instead of guarding a baseline (listed with
an `[audit]` tag).

```ts
import { bench, compare, fixture, group, suiteArgs, task } from "benchkit";

export const meta = { description: "..." };

const args = suiteArgs(); // the run's flags, parsed once per process

group("Matching (sync, per call)", () => {
	bench("rankCandidates", ({ iteration }) => rankCandidates(windows[iteration % windows.length], query, 2015));
});

// Variants must produce the same output, or no winner is declared.
compare("stripDiacritics", { variants: { NFD: stripNfd, map: stripMap }, equal: (a, b) => a === b, batch: 32 });

const server = fixture("server", async ({ onCleanup }) => {
	const managed = await startBenchmarkServer({ seedRows: args.rows });
	onCleanup(() => managed.stop());

	return managed;
});

task("http: browse", async () => {
	const results = await runScenarioMatrix({ suite: "http", unit: "req/s", scenarios, ...args });
	printHttpResults(results);

	return { ok: true, data: { metrics: httpScenarioMetrics(results) } }; // baseline-comparable
});
```

- `bench()` — per-iteration timing with its own warmup and iteration counts (default 10 + 100 sync,
  5 + 50 async; pass `warmup`/`iterations` per unit); one table per `group`. The CLI's `--iterations`
  is a suite flag that a suite may read from `suiteArgs()`, not something `bench()` consumes on its
  own. A bench that returns an array reports its length as `rows`; `baseline: false` keeps a
  diagnostic unit out of the saved baseline.
- `compare()` — A/B over variants of one operation. Variants run in interleaved rounds with a
  rotating order, so drift (JIT tiers, thermal throttling, GC) hits all of them alike; each timing
  covers `batch` calls and the result is the median ns per call, with each variant's factor
  against the fastest. Both variants' per-round samples are saved to the baseline and compared
  like bench units, so the losing implementation stays tracked too.
- `task()` — anything else: load flows, audits, phase sequences. It prints its own tables and returns
  `{ ok, data }`; `ok: false` is a failure under `--strict`, `data.metrics` joins the baseline.
- `fixture()` — lazy and shared within a file; cleanups run in reverse order when the file ends,
  even after an error.

Task names follow `"<suite>: <phase>"`, so `--only` targets them unambiguously.

## Modules

| File                   | Role                                                                                                                                                                             |
| ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `cli.runner.ts`        | `runBenchmarkCli` (the command line: suite discovery, `--profile` re-run, result paths, `prepare`), `profilerFlags` for spawned Bun processes                                    |
| `args.parser.ts`       | the flags and `suiteArgs()` (one parse per process)                                                                                                                              |
| `bench.registry.ts`    | `group`/`bench`/`compare`/`task`/`fixture` and unit collection                                                                                                                   |
| `bench.runner.ts`      | suite listing and selection, execution, `--json`, baselines, `--strict`                                                                                                          |
| `micro.utils.ts`       | `measure`/`measureAsync`, `benchmark`/`benchmarkAsync` (with row counts), `printMicroResults`                                                                                    |
| `compare.utils.ts`     | `compareVariants` (interleaved A/B with the equality check), `printAbResult`                                                                                                     |
| `scenario.utils.ts`    | HTTP load scenarios: `runScenarioMatrix`, `runRequestScenario`, `toScenarioEntries`, `toScenarioResult`, `printHttpResults`, `httpScenarioMetrics`, `jsonRequest`, `stringField` |
| `load.utils.ts`        | `runLoadWindow` (the closed-loop window with warmup), `weightedMix`, `identityIndexFor`, `subnetIp`, `parseSegments`                                                             |
| `task.recorder.ts`     | `Recorder`: per-operation latencies and errors for mixed-load tasks, `recorder.time()`                                                                                           |
| `rss.utils.ts`         | RSS and CPU time from `/proc`: `startProcessSampler`, `startRssSampler`, `startCpuSampler`, `perRequestResources` (per-request RSS/CPU), `startEventLoopLagSampler`              |
| `ab.runner.ts`         | `runAb` (interleaved A/B across two checkouts), `aggregateAbRounds`, `renderAbReport`                                                                                            |
| `environment.utils.ts` | `collectEnvironment`, `environmentMismatches`, `describeEnvironment`                                                                                                             |
| `trend.utils.ts`       | `growthVerdict`, `linearSlope`, `levelsOff` — the leak test for a process whose GC cannot be forced                                                                              |
| `latency.utils.ts`     | `percentile`, `summarizeLatencies`                                                                                                                                               |
| `baseline.utils.ts`    | baseline storage and comparison, Mann-Whitney U                                                                                                                                  |
| `metrics.utils.ts`     | `metric()` and `TaskMetrics` for task results                                                                                                                                    |
| `process.utils.ts`     | `spawnManagedProcess`, `waitForHealth`                                                                                                                                           |
| `report.utils.ts`      | ASCII tables and formatters                                                                                                                                                      |

## Measurement semantics

`bench` keeps its measurement algorithm (warmup counts, nearest-rank percentiles) so numbers stay
comparable with saved baselines. A load window counts a request by its start time (a request begun
during warmup is warmup data even when it finishes after the boundary), sums per-request counters
only for counted requests, and reports the achieved span (`elapsedMs`) as the denominator of every
rate. Each request carries an abort signal (caller cancellation plus an optional `timeoutMs`); a
request that overruns counts as a failed sample with its latency instead of stalling the window.
Changing anything that moves the numbers needs before/after output (`--compare-baseline`).

The policy behind the numbers (determinism classes, required samples, verdict rules, baseline
lifecycle) lives in ReelVault's `docs/benchmarks.md`.
