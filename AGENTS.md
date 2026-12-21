# ReelVault Media Server

Backend: Bun, ElysiaJS, Drizzle (SQLite), Better Auth, TypeBox (`@sinclair/typebox`).
Prefer Bun APIs (`Bun.file`, `Bun.serve`) over Node stdlib.

Load the `karpathy-guidelines` skill before starting any task; if it is not
installed, ask the operator. Never hardcode a local filesystem path in this repo.

## Commands (run from this repo root)

- `bun run format`: Bun formatter **with writes** (formatting + import ordering).
  With no paths it rewrites the whole tree — scope it while working:
  `bun fmt <changed files>`.
- `bun run lint [check...]`: every static check side by side in one run
  (`scripts/lint/lint.script.ts`); it reports all failures together. **There is
  no `check-types` script** — types are `bun run lint types`. Checks: `fmt`
  (`bun fmt --check`), `lint` (`bun lint --no-script`, type-aware), `types`
  (`bun check --no-script`), `deadcode`
  (knip, import cycles included), `duplicates` (jscpd; budget 1% duplicated
  lines), `tests` (test-quality gate, see **Tests**), `awaits` (adjacent awaits
  without an ordered-steps explanation), `blocking` (sync whole-file/process/
  compression calls that can freeze the event loop; a safe one carries
  `// blocks: ok — reason`, or `// blocks: ok-file — reason` in the file header),
  `guard` (rules no linter ships), `migrations` (schema change without migration).
  Name checks to run only those: `bun run lint types tests`. Scoped equivalents
  while iterating: `bun fmt <files>`, `bun lint --no-script <files>`.
  A deliberately ordered await pair is marked `// awaits: sequential-file — reason`
  at the top of the file (or `// awaits: sequential — reason` above one pair).
- `bun run test`: full suite, parallel, each file isolated (memory-guarded;
  accepts test-file paths: `bun run test <path>.test.ts`). `bun test` only works
  from the root (`bunfig.toml` preloads don't apply in subdirectories); a single
  file runs as `bun test <file> --timeout=15000` from the root. The suite runs
  real `ffmpeg`/`ffprobe` (both must be on PATH) and every invocation passes
  `--timeout=15000` — bun's 5s default is not a bound this suite pins.
- `bun run coverage`: same run with coverage; fails under the line floor (85% of
  `src/`; today ~93%) or the 80% function floor, and under a per-file line floor
  on security code (a ratchet from measured values: raise one once CI reports a
  higher merged number, never lower one without a written reason). CI runs this
  instead of `test` — agents do not run it locally.
- `bun run mutation`: sensitivity only, never a certificate. Scoped forms:
  `--files=<path> --max-mutants=4 --max-tests=2`, `--in-diff=<base>`, `--plan`/`--list`
  (no tests run), `--jobs=N`, `--shard=i/n`. Run it on its own (it shares the machine).
- `bun run benchmark <suite...>`: suites in `scripts/benchmarks/` (`packages/benchkit/README.md`); no argument lists them.
- `bun run db:generate --name "descriptive_name"`, `db:migrate`, `db:studio`, `db:seed`, `db:check`, `db:vacuum`, `db:backup`.
- `bun run doctor`, `admin:reset-password`, `admin:two-factor-enforcement` (and the
  other `scripts/admin/` commands): ship in the release archive, run there as `./start.sh <command>`.
- Git hooks (lefthook: scoped `bun fmt` + `bun lint` on commit; full `lint` + `test` on
  push) install via `bunx lefthook install`; `bun install` does not run them
  (`bunfig.toml` keeps lifecycle scripts off). The hooks/CI are the backstop —
  do not duplicate the push gate after every edit.

## Verification — proportional to the diff

Classify **your** changes (`git status --porcelain`); this tree is often dirty
with unrelated WIP that is not yours to format, fix or test around. A check earns
its run by being able to fail because of _this_ diff.

| Tier        | Diff                                                                                                                                                                                                                                                                       | Run                                                                                                                                                                                                                                                                                          |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0 Docs only | `*.md`, TODO, CHANGELOG, comments                                                                                                                                                                                                                                          | Nothing. No format/lint/test/coverage/mutation/benchmark. Verify any link/path/command name you touched exists. (CHANGELOG rules below still apply.)                                                                                                                                         |
| 1 Isolated  | one module's logic, or a single test file                                                                                                                                                                                                                                  | affected test file(s): `bun test <file> --timeout=15000` (find owners with `rg -l <module> src tests` — co-located `*.test.ts` plus any integration file that names it) + `bun fmt <changed>` + `bun lint --no-script <changed>`. If tests changed: also `bun run lint tests`.               |
| 2 Behavior  | one domain/feature (service+repository+route slice), no shared contract                                                                                                                                                                                                    | Tier 1 for that domain + `bun run lint types` + the lint subchecks your diff can trip: `awaits`/`blocking` if you touched awaits or sync I/O, `migrations` if schema touched, `guard` if you touched a tool-enforced area. `duplicates`/`deadcode` only if you added/moved code (see below). |
| 3 Shared    | deps/lockfile, `tsconfig`/`bunfig.toml`/`.oxlintrc.json`/`knip.json`, `scripts/lint/**`, `tests/test.preload.ts`, `tests/helpers/**`, `src/index.ts`, `src/config/**`, schema/migrations, SDK contract bump, shared `utils/`, cross-domain refactor, auth/security surface | Full gate from a clean understanding of the tree: `bun run format`, `bun run lint`, `bun run test`. Plus `bun run lint migrations` + `bun run db:check` for schema; benchmark before/after for hot paths.                                                                                    |

Rules:

- During development run the narrowest check that can fail; widen once at the
  end. An edit invalidates earlier results **for its scope only**.
- Format is always scoped while working (`bun fmt <files>`);
  whole-tree `bun run format` only at Tier 3 (it rewrites unrelated WIP).
- `lint deadcode` when you add/remove/rename exports or files; `lint duplicates`
  when you add non-trivial code. Skip both for a one-line logic fix.
- A single-file test run does not prove the suite (files share one process —
  gate 5). For Tier 1 test _content_ changes that is acceptable during
  development; say exactly what you ran. Tier 3 always runs the full suite.
- `mutation`/`benchmark`/`coverage` are never defaults: mutation for a new
  critical-logic test or when asked (scoped forms above); benchmark only for a
  perf claim/hot path; coverage is CI's.
- Pre-existing failure: prove it (failing files outside your diff — e.g. a
  whole-tree `lint fmt` that fails on untouched files — while your scoped
  checks pass), report with evidence, don't fix drive-by, don't silence.
- Report tier + commands actually run + outcome per command. "Tier 0 — nothing
  run, by design" is complete. Never run `format`+`lint`+`test` for a TODO edit.

## Tests

Contract (long form with worked examples: `.claude/rules/testing.md` —
**read it before writing or changing a test**; Claude loads it path-scoped,
every other agent must open it). A test earns its place by failing when a
behavior that matters breaks; a test that cannot fail is worse than none.
When a test fails, the production code is the suspect first — never bend a test
to match the code (gate 6).

The six gates (a case failing one is rewritten or deleted, never merged):

1. **Provenance** — expected value is a fact (literal, stored row, spec value), never a recomputation via the subject or a helper it uses.
2. **Sensitivity** — breaking the covered code path makes it fail; verify by mutating once, or name the mutation it catches.
3. **Outcome** — assert what the system produced (value/row/body/payload), not mock calls. A call assertion only when the call itself is the invariant, stated in the title.
4. **Ownership** — the test file exercises code from its own folder/area.
5. **Independence** — no dependence on host (GPU/DRM/cores), ffmpeg build, clock speed, or process-wide state from other files (`mockModuleWithRealExports`, literal probe sets, clear budgets in `beforeEach`/`afterAll`; see long form).
6. **Reality** — input is a case the product produces; expected value settled from the behavior/spec first. Change an expected value only against a written fact (spec, documented behavior, reported bug), named in the commit/CHANGELOG.

Never: existence (`toBeDefined`, bare `not.toThrow`), loose bounds
(`toBeGreaterThan(0)`), stub's own value as expectation, error _message_ text
(assert `category`+`code`), whole-object asserts for one field (`toMatchObject`),
behavior-free constant tables, third-party behavior, schema-enforced per-field
rejections, duplicates, assertion-free cases, fixtures shaped to today's code.

Shape: title in domain language ("refuses to restore while a stream is active",
never "works"/"handles"/"should"); arrange-act-assert, one behavior; always
`await` `.rejects`/`.resolves`; mocks only for what leaves the process (network,
ffmpeg/ffprobe, clock, plugins) — if mock setup dwarfs the assert, use the real
dependency; timezone bugs pinned with `useTimeZone()` (`tests/helpers/time-zone.helper.ts`);
plugin hooks registered on the real `pluginHookBus` and unsubscribed in `afterEach`.

Gate: `bun run lint tests` fails on the static forms (recomputed expectations,
existence-only, call-only, bare `toThrow()`, loose bounds, cross-folder subjects,
host-probe reads). Fix the assertion, not the rule. Reality/outcome/sensitivity
need the reviewer + mutation check.

**Failure log:** every test failure you fix gets a row in `docs/test-failure-log.md`
before merge with verdict **caught regression** / **change detector** / **test
bug**. Fix a test bug at its root, never a wider timeout or retry. Change-detector
files are deleted after the two-week window; authorization/privacy/migration/
concurrency tests are never deleted. (A Tier 0 docs edit fixes no test failure
and writes no row.)

## Changelog

A behavior change updates `CHANGELOG.md` in the same task, under the newest
heading without a git tag. Sections: `### Features`, `### Fixes`, `### Performance`,
`### Performance benchmarks`, `### Additional measurements`. English, 1–2 short
sentences for a reader who doesn't know the codebase: what changed and, for
performance, **Before → After**. No implementation history, root causes, TODOs,
caveats, file paths, rationale or commit hashes. Refactors, test cleanups and
docs-only edits are not logged. A performance claim needs before/after numbers
from `bun run benchmark`, regressions included; a bug fix does not. Same rules
apply to `sdk/CHANGELOG.md`.

Release boundary (check git before every entry, never from memory): last release
`git tag --list 'v*' --sort=-v:refname | head -1`; range `git log --oneline <last-tag>..HEAD`.
A `feat` commit needs a Features entry; check newness with
`git grep -l '<identifier>' <last-tag> -- src`. `### Fixes`/`### Performance`
describe only behavior shipped in the last release — a fix for code first
appearing in the unreleased version is dropped or folded into its Features
entry. A version heading must match a git tag or `package.json` version; released
sections are not reworded except to correct a factual error (name the git
evidence in the commit).

**Never log a fix or optimization for functionality added in the same
unreleased version** - fold it into that feature's entry or drop it. Write for a
reader who does not know the codebase: one outcome per entry, 1-2 short
sentences, result first; no root causes, benchmark-harness details or
intermediate measurements, and a performance entry keeps only its headline
Before → After numbers.

## Rules enforced by tools — don't work around them

If one seems wrong, stop and ask the user.

- No suppression comments (`oxlint-disable`, `@ts-ignore`, `@ts-expect-error`, `@ts-nocheck`). A type error is fixed in the model (TypeBox `t.Optional`/`t.Nullable`, return types, hydration), not with a cast.
- No weakening `bunfig.toml`, `.oxlintrc.json`, `tsconfig.json`; no new `ignores`/`ignorePatterns`. No knip `ignore` entries, no `@public`. Delete unused code.
- No `test.skip`/`test.todo`/`.only`/environment-gated `skipIf` — a test that cannot run fails loudly.
- A `DomainError` raised in `catch` keeps the original as `cause` (`reelvault/no-lost-error-cause`).
- Cross-folder imports use `@/`; only same-folder stay relative (`import/no-relative-parent-imports`, off for tests and `src/config/version.constants.ts`). The layer boundaries (nothing imports `api/`, `api/` does not import repositories/workers/integrations, and so on) are `eslint/no-restricted-imports` overrides in `.oxlintrc.json`. One import per module; one array syntax (`T[]` simple, `Array<T>` complex).
- No explicit `any` (`typescript/no-explicit-any`). Type-aware rules
  (`no-floating-promises`, `no-misused-promises`, `await-thenable`,
  `no-unsafe-type-assertion`) run in `bun lint`.

`bun run lint guard` checks what no linter ships: suppressions, env-gated skips,
new ignore entries, `@public`, strict TS flags, the local rule plugin and its
contract severities, and that a global `bunfig` rule never shadows a scoped
`.oxlintrc.json` override.

## Readability (`scripts/lint/local-rules.plugin.ts` + the lint config fails the build on these)

- Ternary only between two short values; a branch carrying a call past 80 chars or any `await` is `if`/`else` or early return (`reelvault/long-ternary`).
- Same subject compared ≥3 times in `if`/`else if` → `switch` (`reelvault/else-if-chain`).
- Stateless helpers are named exports; never an `export const *Utils = {...}` object (`reelvault/no-namespace-object`); call siblings by name.
- A class owns state/lifecycle/invariants; a stateless service is a `createX(deps)` factory.
- Positive conditions: no `!` where an `else` follows, no `else` after `return` (early-return `if (!ok) return;` is preferred).
- One function, one job: cognitive complexity ≤ 20, ≤ 100 lines, ≤ 5 params, nesting ≤ 4.
- `catch (error)`; prefer loops over `forEach`/`reduce` where clearer; no `console.log` outside scripts. Nullish via `isNullish()`/`isNotNullish()` (`src/utils/types/type.utils.ts`); `==`/`!=` banned.
- Duplication budget 1% (`bun run lint duplicates`) — extract, don't clone.

## Code

- Flat, imperative; no speculative abstractions or deep nesting. DTOs from `Static<typeof Schema>`; DB rows from `$inferSelect`/`InferTable` — library types, not hand-rolled ones.
- `exactOptionalPropertyTypes` is on: an optional property that may receive explicit `undefined` is `foo?: T | undefined`.
- Two independent I/O awaits → `Promise.all`, **except inside a transaction**: there every statement is awaited sequentially, reads included (`reelvault/no-promise-all-in-transaction`; a rejected `Promise.all` doesn't wait for writes still in flight, which then commit outside the rolled-back transaction).
- `detach()` only for best-effort side effects that catch+log their own errors and cannot reject (audit, notifications, plugin events, telemetry) — never a write or cache invalidation the response depends on.
- Prefer the Drizzle query builder and schema-bound `sql` templates. Raw SQL / `client.run|all` with `sql` is last resort (Drizzle can't express it, or a benchmark proves it faster): interpolate identifiers from `schema`, never literal table/column names, and comment why.
- `bun fmt` owns formatting. Don't hand-format.

## Architecture

- Layers: `api/` (HTTP) → `services/` (use cases) → `repositories/` (data access). `modules/` (feature engines), `workers/` (jobs), `plugins/` (runtime) sit beside services and call repositories/services directly. `system/`, `integrations/`, `config/`, `utils/` are the base. Use `betterAuthApi.*`, not `auth.api.*`.
- No ports, no `wiring/`: import what you need directly. Cycles (`import/no-cycle`) are fixed by moving shared code down, never by indirection. Worker handlers load features back lazily (`await import(...)` — not a cycle edge).
- Runtime supervisors (`system/`, library watcher) never import upward and never register themselves at import time: the composition root `src/index.ts` hands them providers/listeners (`registerActiveStreamsProvider`, `registerAlertListener`, `registerStateListener`, watcher `registerScanner`/`registerLibraryScanner`, ordered `Shutdown`). The one integration callback is Better Auth's user write (`integrations/better-auth/better-auth.ports.ts`, registered by `registerAuthListeners()` at boot and in `tests/test.preload.ts`).
- Errors: `throw new DomainError(category, message, { code, params })`. Message is for logs; API responses carry code+params, never user-facing text.
- No `new X()` at module scope in cycle-prone modules (TDZ) — lazy getter or callback registration.
- Most repositories override `findById`/`findByPrimaryId` to hydrate relations — check overrides before deduplicating "identical" methods.
- A projection (`parseFields({ fields })`) lists every field its consumer reads; type consumers from the repository return type, never a hand-written optional-field interface.

### Services

- Oversized feature = folder of plain functions by concern (`reads`, `writes`, `markers`, …) + a logic-free facade object (`export const mediaService = { getAll, … }`). Functions report through one shared `SafeExecuteContext` in `<feature>.logger.ts` (`runSafely(...)`); never thread `state` or pass siblings as callbacks — call them.
- A class only for per-instance state/injected collaborators (`UpdateInstallService`, `PluginManager`, `MetadataProcess`). A constructor `dependencies` object is a seam for what leaves the process (ffmpeg, providers, clock), not repositories — tests use the real DB.

### Plugin extension points (`system/extensions/`)

- `plugin.events.ts` — `pluginEventBus.publish/emit` after the fact (fire-and-forget, time-boxed).
- `plugin.hooks.ts` — `pluginHookBus.run(name, candidate)` before acting; frozen candidate, hook returns replacement, `rejectPluginHook()` stops it. New hook point: add candidate type to `PluginHookCandidates`, call `run` at the act site, and validate the replacement there.
- `plugin.access.ts` — `pluginAccessBus.check(context)` allow/deny (stream access).

Plugins reach data through services, never repositories — a plugin write passes the same checks/events/hooks as a core write. Planned 1.4.0 hook points: `TODO.md`.

## HTTP API

Contract: `docs/api-design.md` (ADR 0012); 1.7.0 route migration: `docs/migration-1.7.md`; query/envelope: `docs/query-contract.md`.

- An endpoint is a resource, not a view: never assemble several resources, never name one `bootstrap`, `*-view`, `dashboard` or after a client.
- Split decision composites, not domain resources: an endpoint that glues unrelated entities into one screen payload (`details-view`, `playback-sessions/view`) becomes the individual resources, and a client loads them progressively (hero first, sections as needed) instead of blocking on one big answer. `include` joins related data of one resource that a caller needs together (`mediaFile` + `streams`); it never assembles a screen. Do not split a resource into per-field endpoints.
- Default response is the frozen core of the resource. Never add a core field or make an `include` default; new data is a new `include` or a field outside core. Core change = breaking change + ADR.
- Placement: `/me` caller-owned, `/admin` admin-only, `/auth` credential exchange, `/ext/:pluginId/*` plugin routes, `/lookup/*` external lookups; everything else top-level.
- Collections return `Page<T>`; mutations return the resource (not `{ success }`); bulk is `POST /resources/bulk-<verb>`; risky routes take `dryRun` (no `/preview` routes); slow work answers `202` with a pollable resource; missing = `404`.
- Every schema named (`$id`) in `sdk/common`, exported under its type name, described in OpenAPI (route, params, fields, enums, every error status). SDK client follows `operationId`; never `ReturnType<typeof client.x>`.
- Backward compatibility is the server's job and is never optional: removing or renaming a route adds its old path to `src/api/routes/compat/` in the same change, and `api-1-6.inventory.test.ts` fails otherwise. Rule and removal procedure: `docs/migration-1.7.md` ("The rule for every release").
- A route change updates `docs/migration-1.7.md` (while unreleased), the OpenAPI description, and `CHANGELOG.md` — in the same change.

## Layout and naming

Put new code where it belongs; don't create a new top-level folder in `src/` or a
loose file in the `src/` root (only `src/index.ts`) without asking. One folder =
one responsibility; place by feature, not by kind.

```
src/
├── index.ts          entry point + composition root: boot, HTTP app, shutdown order
├── api/              HTTP transport: routes (*.routes.ts), middleware, schemas, web UI serving
├── services/         use cases: one folder per feature (admin, auth, catalog, media, playback, plugins, trickplay, …)
├── repositories/     data access: one repository per entity; readers (*.reader.ts) for large cross-entity DTO reads
├── modules/          feature engines: streaming, scanner, images, subtitles, trickplay, downloads, realtime, recognition, …
├── plugins/          plugin runtime: loader, lifecycle, catalog, capability implementations
├── workers/          background job runtime + job definitions
├── system/           runtime supervisors (allocator, rescue, shutdown, data dirs) + extensions/ (plugin buses)
├── integrations/     external processes/services: ffmpeg, ffprobe, sharp, better-auth, drizzle-orm (schema, migrations, factory)
├── config/           env, server settings (config/server/), system settings, version, system-resources.service, worker ids, rate-limit overrides
└── utils/            pure helpers; no application dependencies
```

Import boundaries (`eslint/no-restricted-imports` overrides, alias imports only; relative
imports unchecked — use `@/` across folders):

- Nothing imports `api/`. `api/` doesn't import `repositories/`, `workers/`, `integrations/`, `drizzle-orm`, `better-auth` — reads, enqueues and framework calls go through the owning service.
- `services/`, `modules/`, `workers/`, `system/` don't import `elysia`, `drizzle-orm`, `better-auth`. `plugins/` additionally doesn't import `repositories/`, DB factory/schema.
- `repositories/` doesn't import `api/`, `services/`, `modules/`, `plugins/`, `workers/`, `system/` — it is the leaf; types it returns are declared there. A repository never sees an HTTP concept (flatten caller context in the service first, e.g. audit).
- `integrations/` doesn't import any application layer; `config/`+`utils/` depend only on each other. (`config/system-resources.service.ts` stays in `config/` although it reads host CPU/RAM: `integrations/` and `utils/` import it and can't import `system/`.)
- Inside `integrations/drizzle-orm/`: `query/` = feature-blind building blocks (table access, `parsing/`, `keyset/`, transactions, prepared statements); `utils/` = domain-tied helpers; `schemas/`, `relations.schema.ts`, `migrations/`, `database.factory.ts` = schema, graph, migrations, connection.
- Repositories: `repositories/<domain>/` mirroring `services/` (ADR 0011); `*.repository.ts`/`*.reader.ts` at domain root are the public surface, writers/mappers/utils beside them; `shared/` only for code ≥2 domains use that knows no domain; pure helpers (`*.utils|types|mapper|sql|schema|constants.ts`) are domain-private — another domain imports the repository/reader/writer or the helper moves to the domain root/`shared/`. New domain = ADR + guard list + architecture doc. Inside `services/catalog/metadata/` group by responsibility (`refresh/`, `process/`, `records/`, `providers/`); `metadata.service.ts` stays the facade.

### File names

`<subject>.<role>.ts` — reuse established suffixes, don't invent one without
asking: `service, repository, schema, routes, reader, writer, mapper, validator,
guard, middleware, cache, factory, runtime, adapter, store, runner, scheduler,
policy, manager, loader, parser, builder, registry, utils, types, constants,
config, definitions, bench, resolver, strategy, publisher, importer, tracker,
pipeline, cleaner, extractor, watcher, operation, limiter, aggregator, errors,
failures, environment, plugin, scanner, processor, matcher, logger, recorder,
monitor, initializer, reaper, seeker, coordinator, lookup, waiter, selector,
locator, walker, exporter, eviction, diagnostics, indexer, fetcher, hardener,
fanout, projection, allocator, connection, installer, history, report, ports,
events, hooks, access` — plus established: `worker, args, filters, threads, rooms,
scope, stream, planner, detector, graph, batches, blobs, operations, playback,
media, metadata, storage, http, jobs, markers, process, process-runner,
process-tracker, probe-budgets, transcode-args, keyframe-probe, hls-muxer,
frame-extract, operation-log, manifest, metrics, status, session, session-cache,
api, write, services, operation-reliability, profile-policies, media-write,
metadata-write, capabilities, actions`. Never `.common`, `.helpers`, `.misc`,
`.validation` (→`.validator`), `.schemas` (→`.schema`), `.definition` (→`.definitions`).
Only `index.ts` entry points/barrels lack a suffix. Test helpers: `.helper.ts`/`.fixture.ts`;
scripts: `.script.ts`; preload: `tests/test.preload.ts`. A test file is
`<subject>.test.ts` named after its module (second file names the behavior:
`media-files.reassign.test.ts`).

### Lifecycle — know when code runs before placing it

| Folder                             | Runs                                                             | Rule                                                                   |
| ---------------------------------- | ---------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `config/`                          | read at boot; settings via cache; resource monitor boot→shutdown | write invalidates cache; monitor timer `.unref()`, cleared at shutdown |
| `integrations/drizzle-orm/`        | opened/migrated at boot                                          | closed late in shutdown, after all writers                             |
| `system/`                          | allocator + rescue timers at boot                                | `.unref()`, cleared at shutdown                                        |
| `plugins/`                         | loaded at boot; installed/updated live                           | unloaded before DB closes                                              |
| `workers/`                         | scheduler/pools after DB                                         | stopped before DB closes                                               |
| `modules/`                         | started by services/workers                                      | ffmpeg processes killed at shutdown                                    |
| `services/` `repositories/` `api/` | per request                                                      | no global mutable state (bounded caches excepted in repositories)      |

Shutdown order (`shutdownSteps` in `src/index.ts`): systemd-watchdog, streaming,
playback-progress, notification-deliveries, realtime, discovery, http, library-watchers,
resource-allocator, system-resources, server-rescue, event-loop-blocker, workers,
xml-parse-pool, sidecar-artwork, download-sweeps, ffmpeg, plugins, bulk-download-pool,
sidecar-sync, database, instance-lock. (Streaming before realtime: ending
sessions emits frames/events to still-live realtime; playback-progress flushes
coalesced positions after streaming, before realtime/DB; notification-deliveries
stops the durable outbox poller and waits for its drain in flight while realtime,
plugins and DB are still open (unsent rows stay pending for the next start; there is
no shutdown flush); intake stops early, DB closes last.) A new long-running component (timer, socket,
child process, watcher, bounded cache) follows `docs/lifecycle.md` and gets a row
in its shutdown table; the list in `src/index.ts` is the source of truth. Moves/
renames are refactors: no CHANGELOG entry.

## Schema and migrations

- Schema, relations, migrations: `src/integrations/drizzle-orm/` (`migrations/`). A new table referencing another adds relations to `relations.schema.ts` in the same change (owning side + inverse `r.one`/`r.many` where traversed).
- Schema changes via `bun run db:generate --name "<version>_release"` (version being prepared, e.g. `1.3.2_release`). Never `db:push`. Never hand-write/edit/assemble migration files.
- Exactly **one unreleased migration folder** per upcoming release: until tagged, further schema changes rebuild that same folder (delete + regenerate with the same `--name`). A tagged release freezes its migration — never edit/rename/regenerate; the next change starts `<next-version>_release`.
- `bun run lint migrations` fails on schema change without migration. After an `sdk/` change: publish from `sdk/` (human step), then bump `@reelvault/sdk` here and in website/plugin consumers.

## Runtime invariants

- `createHttpApp()` middleware order is fixed from `src/index.ts`: `cookieSchemeMiddleware` (first — every later hook reads cookies as Better Auth expects), `domainErrorsMiddleware`, host allow-list, security headers, request logger, response cache, dedup, compression, CORS, body limit, OpenAPI, client IP, rate limit, API router, metrics, web UI wildcard.
- Keep the polling fallback in `waitForFile` (`fs.watch` alone misses events on some filesystems). Serve media as lazy `BunFile`; thread `request.signal`; `throwIfAborted` before acquiring a semaphore.
- Caches bounded (TTL/LRU, named constants); a write invalidates **after** its transaction commits, never before (a pre-commit drop is refilled with the old row by a concurrent read). Timers `.unref()` + cleared at shutdown.
- Never `stat`/`exists` a library/user path unbounded: `getFileStats`, `statWithTimeout`, `fileExists`, `isRegularFile` (`src/utils/filesystem/file.utils.ts`). Deadline+cancellation = `timeoutSignal(ms, signal)` (`src/utils/async/cancellation.utils.ts`), not hand-built `AbortSignal.any`.
- Every ffmpeg/ffprobe process through `runTracked` (`src/integrations/ffmpeg/ffmpeg.spawn.utils.ts`). Session ending through `services/auth/session-revocation.service.ts` (rows + cache + sockets together). Worker-operation enqueue through `enqueueWithOperation` (`src/workers/core/worker-operation.service.ts`).
- Never hardcode CPU/RAM budgets or read `os.cpus()` — derive from `system-resources.service`. SQLite is synchronous: indexed/minimal queries, `findPageWithQueryMap` pagination, `mapChunked`/`forEachChunked` for id lists.

## Detailed rules — load only for matching work

- Tests (`**/*.test.ts`, `tests/**`): `.claude/rules/testing.md` (long form of the contract above).
- Benchmarks (`scripts/benchmarks/**`, `packages/benchkit/**`): `.claude/rules/benchmarks.md`; suites are single files registered via `task`/`compare`/`bench`, hot paths measured before/after with `--save-baseline`/`--compare-baseline --strict`.
- Parallel/multi-agent work, worktrees, gates, merge order: `docs/agent-workflow.md`.
- Architecture tree: `docs/architecture.md`. Lifecycle ownership: `docs/lifecycle.md`.
