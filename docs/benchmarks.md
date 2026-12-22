# Benchmarks

How ReelVault benchmarks are written, what their numbers may claim, and how a
verdict is decided. API and flags: `packages/benchkit/README.md`. Suites live in
`scripts/benchmarks/` and run through `bun run benchmark <suite...>`.

## Vocabulary

- **Suite** — one `scripts/benchmarks/<name>.bench.ts` file. It registers units.
- **Unit** — one `bench`, `compare` or `task` inside a suite.
- **Audit** — a deterministic check (exact counts, flags, pins). It either passes or fails.
- **Load** — a timed run (HTTP windows, throughput, latency). It has noise and needs statistics.
- **Baseline** — a local JSON snapshot of bench samples and task metrics, compared later.
- **Verdict** — `faster`, `slower`, `equivalent` or `inconclusive` for one unit against a baseline.

## Determinism classes

Every suite declares what it is; a number from one class never supports a claim from another.

| Class              | Examples                                        | May claim                                                                             |
| ------------------ | ----------------------------------------------- | ------------------------------------------------------------------------------------- |
| A. Audit           | `query-count`, `query-plan`                     | A pass/fail fact: N statements, this plan flag, this ordering. Exact, gated in CI.    |
| B. Micro timing    | `matching`, `recognition`, `database` benches   | A relative change with a confidence interval and a practical threshold.               |
| C. Load            | `http`, `static`, `scenarios`, `response-cache` | Throughput and tail latency under a named workload; trends, not micro-percent claims. |
| D. Resource / leak | `memory`, `plugin-worker`, RSS/CPU phases       | A monotonic trend (growth vs plateau), never a single sample as proof.                |
| E. Profile         | `--profile` output                              | Where time went. Timings under a profiler are relative only.                          |

A suite that only prints numbers is an audit or a diagnostic; it is not a
regression guard. Mark it `audit: true` in `meta` (the listing shows `[audit]`)
and keep it out of `all` with `optIn` if it cannot fail. `compare()` variants,
task metrics and bench samples that reach a baseline are the only things that
guard a regression.

## Rules for a benchmark author

1. **Name the decision.** The suite header states the one decision it protects;
   delete the file when that decision is settled.
2. **Use production-shaped data.** Seed through `lib/seed.utils.ts` /
   `suiteServerFixture`, never toy arrays; assert the fixture's size or shape
   before measuring.
3. **Consume every result.** Return or accumulate the measured value so the JIT
   cannot delete the work; a benchmark whose time collapses when the result is
   dropped is broken.
4. **One input shape per unit, non-final inputs.** Take inputs from state or
   `suiteArgs()` instead of literals; JSC specializes on shapes and constant-folds
   literals.
5. **Time only the operation.** Setup, reset, GC, assertions and logging stay
   outside the timed region; one iteration measures one operation (or a
   documented batch, reported per call).
6. **Warm up and prove it.** Report the warmup and either an independence
   decision or a documented fixed floor; warmup samples never enter statistics.
7. **Report the distribution.** p50/p95/p99/max and a CI for the mean; never a
   best-of-N number or stddev as the latency summary.
8. **Make load realistic.** For request/response, state the workload, the
   achieved rate, the error rate and the tail; include an overload or error-path
   point when the decision is about resilience.
9. **Pin the environment.** The baseline carries the host fingerprint; a
   comparison across CPU/Bun/OS is refused unless explicitly overridden.
10. **Make a statistical claim.** Every verdict carries a delta, a CI and a
    threshold; "unchanged" is not a certificate of no change (see limits).

## Samples, warmup and defaults

- `bench`: 10 warmup + 100 samples (sync), 5 + 50 (async), unless the unit passes
  its own `warmup`/`iterations`. `compare`: 50 warmup rounds + 200 interleaved
  rounds, rotating order, `batch` calls per timing.
- A baseline verdict needs **at least 8 samples per side**
  (`MIN_SAMPLES_FOR_VERDICT`); below that the verdict is `noisy` by design.
- A load window defaults to 2 s warmup + 10 s measure per scenario and
  concurrency `1,10,50,100`; `--quick` keeps the fast subset.
- HTTP load is closed-loop by default. `--arrival-rate <n>` switches to an open
  arrival schedule: response time is measured from the intended start, so a
  stalled server shows up in p95/p99 instead of being omitted. Streaming stays
  closed-loop on purpose (the player pulls bytes under backpressure).
- Task metrics are one number per run. Give a metric several run samples
  (`samples`) when you want the range-based verdict; otherwise it is compared
  with the 20% task threshold and no significance test.
- `--repeat <n>` runs named suites in n independent processes. The saved
  baseline keeps each run median (`runMedians`) and, for task metrics, one
  sample per run. A comparison uses run medians once both sides have at least 3
  runs; three runs can prove equivalence but never a difference.

## Metric naming and direction

- Task names are `"<suite>: <phase>"`, so `--only` targets them unambiguously.
- Metric keys name the quantity and its unit: `"browse req/s"`, `"browse p99 ms"`,
  `"RSS MB"`, `"statements"`, `"errors %"`.
- `higherIsBetter` is `false` for latency, memory, CPU and error rate, `true` for
  throughput.
- One metric = one number. Do not encode a distribution in a single value; use
  `samples` or separate p50/p95/p99 keys.

## Verdict policy

A bench unit (and every variant of a saved `compare()`) is compared by:

1. median delta (percent, `relativeDeltaPercent` — a zero baseline is a full
   ±100% move, a negative baseline keeps the sign of the change),
2. a deterministic bootstrap 95% CI of that delta (seeded by the unit key),
3. a two-sided Mann–Whitney U p-value (tie-corrected normal approximation),
4. Benjamini–Hochberg across every tested comparison in the run,
5. a practical threshold: 3% for micro units, 20% for task metrics.

Verdict:

- `equivalent` — the whole 95% CI sits inside ±threshold (TOST-style
  equivalence with a conservative interval).
- `faster` / `slower` — the CI excludes zero, |delta| ≥ threshold and the
  adjusted p < 0.05.
- `inconclusive` — anything else. This is the honest answer for a wide interval:
  a power limit, never a pass.

The MDE column is the approximate minimum detectable effect at 80% power. If
MDE > threshold, the comparison cannot prove equivalence and the verdict will be
`inconclusive`; add samples or use interleaved A/B.

With `--repeat`, the observations are the per-run medians, not the samples
inside one run (they share that run's JIT, thermal and load state). Small run
sets use an exact Mann–Whitney permutation instead of the normal approximation,
which is anti-conservative at n = 3.

`--strict` exits non-zero on a `slower` verdict, a failed task, a failed equality
check or a unit missing on either side (units excluded by `--only` are not
missing).

A/B across checkouts (`--ab-a/--ab-b`) pairs per-round values of the two sides,
reports the mean paired delta with a 95% t interval, and warns below 5 rounds.
Fewer than 2 paired rounds is always `inconclusive`.

**Limits (state them with the result):** one baseline run cannot separate a code
change from run-to-run drift; the CI is within-run only. A 5% regression at ~20%
CV is `inconclusive`, not `slower` — a power limit, not a pass. Compare
interleaved A/B between checkouts before trusting a small delta, and repeat runs
before trusting a task metric.

## Baseline lifecycle

- Saved with `--save-baseline[=path]` (default `benchmark-results/baseline.json`),
  compared with `--compare-baseline[=path]`.
- **Local only.** `benchmark-results/` is gitignored; baselines, JSON, profiles
  and A/B reports never go to GitHub. No benchmark artifact is committed and no
  dashboard is published.
- A save merges into the existing file for the same environment instead of
  replacing other suites; a different environment replaces it with a warning.
- A comparison against a baseline from another CPU, core count, memory size, Bun
  version or OS family is refused unless `--allow-environment-mismatch`.
- The schema is the current one; there is no backward compatibility. Regenerate a
  stale baseline.

## Audit vs load in CI

- Deterministic audits (`query-count`, `query-plan`) run with `--strict` and gate
  a change: a new N+1 or a full scan fails.
- Load suites are advisory. They need a quiet, fingerprinted host and a baseline
  that only exists locally; CI numbers are not a certificate.
- A regression found by a load suite is a lead: reproduce locally, then decide
  with an interleaved A/B.

## Suite anatomy and isolation

- One concern per suite; `meta.description` is what the suite list shows;
  `meta.optIn` keeps a heavy or environment-dependent suite out of `all`.
- Use `fixture()` for shared setup; cleanups run in reverse order even after an
  error. Never patch a shared repository/global without restoring it in `finally`.
- `--isolate` runs each suite in its own process with a fresh database; it is the
  default for `all` because several suites seed the same process-wide database.

## Review checklist for a benchmark change

- [ ] The suite names its decision and has `meta.description`.
- [ ] It runs real code and production-shaped data (no copied kernels, no mocks of
      the subject).
- [ ] Every measured value is consumed; inputs are non-final and one shape per unit.
- [ ] Setup, GC and assertions are outside the timed region; warmup is explicit.
- [ ] Sample counts reach the verdict floor, or the unit is marked audit-only.
- [ ] Metrics have a unit, a direction and (if repeated) `samples`.
- [ ] A failing run is visible: `ok: false` or a throw, never a silent print.
- [ ] The before/after numbers are in the change description, regressions included.
- [ ] No baseline, profile or result artifact is committed.

## References

- Kalibera & Jones, _Rigorous Benchmarking in Reasonable Time_ / _Quantifying Performance Changes with Effect Size Confidence Intervals_.
- Georges, Buytaert & Eeckhout, _Statistically Rigorous Java Performance Evaluation_.
- Mytkowicz et al., _Producing Wrong Data Without Doing Anything Obviously Wrong!_
- Gil Tene, _How NOT to Measure Latency_; HdrHistogram.
- Brendan Gregg, _Active Benchmarking_ and _Systems Performance_.
- Marc Brooker, _Good Performance for Bad Days_; _Is the Mean Really Useless?_
- Criterion.rs user guide; asv tuning guide; JMH samples 08/10/11/13; Node.js `node:bench` docs.
