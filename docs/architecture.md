# ReelVault server architecture (current state)

This document describes the **current** `src/` tree, not a target design. Source of truth for the code is `../AGENTS.md`; the 1.4.0 program plan is supplied by the operator and is not stored in this repository.

**Decision D-001 / audit C.1:** the layered model stays: `api → services → repositories`, with `modules/`, `workers/` and `plugins/` beside the services, and `system/`, `integrations/`, `config/`, `utils/` as the base. The vertical-slice rewrite from `.opencode/plan/reelvault-refaktor-1.4.md` (`app/platform/features`, `app/container.ts`, `features/<module>`, `*.api.ts`, `*.table.ts`, checker v2, removal of Proxy, `Shutdown` without an explicit list, `src/main.ts`) is **stale and is not the target**. It is based on paths that do not exist. Only its useful ideas remain in scope: more hook/event call sites (TODO.md Part 2), additive RFC 9457 errors, a plugin sandbox spike with a hardened in-process fallback, a single-writer ownership checker, typed post-commit events and a lifecycle audit.

Do not create a new top-level folder in `src/`, and do not add a loose file to `src/` root (only `src/index.ts` lives there), without asking first.

## Folder map

| Folder          | Responsibility                                                                                                                                                                       | When it runs                                                           |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| `src/index.ts`  | entry point and composition root: boot, HTTP app, shutdown steps                                                                                                                     | once, at process start and shutdown                                    |
| `api/`          | HTTP transport: Elysia routes (`*.routes.ts`), middleware, TypeBox schemas, web UI serving, HTTP helpers                                                                             | per request                                                            |
| `services/`     | use cases, one folder per feature (admin, auth, catalog, libraries, media, playback, plugins, updates, users, …)                                                                     | per request                                                            |
| `repositories/` | data access, one folder per domain (`admin/`, `catalog/`, `media/`, `users/`, `workers/`, …): `*.repository.ts` and `*.reader.ts` are the public surface, DTOs as results (ADR 0011) | per request                                                            |
| `modules/`      | feature engines: streaming, scanner, images, subtitles, trickplay, downloads, realtime, artifacts, recognition, metadata-sidecars                                                    | started by services/workers; ffmpeg killed at shutdown                 |
| `workers/`      | background job runtime (`core/`), scheduler, pools and job definitions (`definitions/<area>/`)                                                                                       | scheduler and pools start after the database                           |
| `plugins/`      | plugin runtime: loader, lifecycle, catalog, capability implementations                                                                                                               | loaded at boot, installed/updated at runtime, unloaded before DB close |
| `system/`       | runtime supervisors (resource allocator, server rescue, shutdown, data directories) and `extensions/` (plugin event, hook and access buses)                                          | timers start at boot, `.unref()` and cleared at shutdown               |
| `integrations/` | external processes/services: ffmpeg, ffprobe, sharp, better-auth, drizzle-orm (schema, relations, migrations, factory, generic query building)                                       | DB opened and migrated at boot, closed late in shutdown                |
| `config/`       | env, server and system settings, version, host resource service, worker id categories, rate-limit overrides                                                                          | read at boot; settings through a cache                                 |
| `utils/`        | pure helpers; no application dependencies                                                                                                                                            | anywhere                                                               |

## Dependency rules

There are **no ports and no `wiring/` folder**: a module, worker or supervisor imports the repository or service it needs. Import cycles are caught by `import/no-cycle` (part of `bun run lint`); fix a cycle by moving shared code down, not by adding an indirection. No `new X()` at module scope where a cycle can cause TDZ — use a lazy getter or callback registration.

Enforced by `eslint/no-restricted-imports` overrides in `.oxlintrc.json`. Use `@/` for imports across folders; keep same-folder imports relative.

| Layer                                          | May call                                        | Must not import                                                                     |
| ---------------------------------------------- | ----------------------------------------------- | ----------------------------------------------------------------------------------- |
| `api/`                                         | services                                        | repositories, workers, integrations/drizzle-orm, better-auth; nobody imports `api/` |
| `services/`, `modules/`, `workers/`, `system/` | services, repositories, config, utils           | `elysia`, `drizzle-orm`, `better-auth`                                              |
| `plugins/`                                     | services, `system/extensions` buses, SDK        | repositories, DB factory/schema, `elysia`, `drizzle-orm`, `better-auth`             |
| `repositories/`                                | integrations/drizzle-orm query building, schema | `api/`, `services/`, `modules/`, `plugins/`, `workers/`, `system/`; no HTTP concept |
| `integrations/`                                | config, utils                                   | any application layer                                                               |
| `config/`, `utils/`                            | each other only                                 | application layers                                                                  |

Supervisors in `system/` and the library watcher are imported by almost everything, so they never import upward. The composition root hands them what they report to or call. A module never registers itself at import time.

Inside `integrations/drizzle-orm/`:

- `query/` holds generic building blocks with no feature knowledge: table access, parsers (`parsing/`), keyset pagination (`keyset/`), transactions, prepared statements, `findPageWithQueryMap`.
- `utils/` holds domain-tied helpers (joins, stable keys, media projections).
- `schemas/`, `relations.schema.ts`, `migrations/` and `database.factory.ts` hold schema, relation graph, migrations and the connection factory.

Inside `services/catalog/metadata/`, group by responsibility (`refresh/`, `process/`, `records/`, `providers/`); `metadata.service.ts` stays the facade. A large feature is a folder of plain functions plus a facade object that owns no logic or state. A class is for real per-instance state or injected collaborators; a constructor `dependencies` object is a test seam for what leaves the process, not for repositories (tests use the real database).

## Composition root and lifecycle

`src/index.ts` is the only composition root. It creates data directories, cleans stale temp files, applies pending migrations, runs backfills/media-stats seeding, registers Better Auth listeners, settles interrupted update runs, loads runtime settings, validates bind/origin/setup-token safety, registers runtime providers, creates the HTTP app via `createHttpApp()`, starts listening, and owns the ordered `Shutdown` steps.

Runtime provider registration in `registerRuntimeProviders()` includes streaming lifecycle, allocator providers (`registerActiveStreamsProvider`, `registerActiveWorkersProvider`), `registerAlertListener`, server-rescue actions/pressure/speed/state listeners, library-watcher scanners and the startup update check. The one integration callback (Better Auth's own user write, `integrations/better-auth/better-auth.ports.ts`) is registered by `registerAuthListeners()` in `services/auth/auth.service.ts` at boot and in `tests/test.preload.ts`.

`createHttpApp()` (`api/http-app.factory.ts`) fixes the middleware order: `cookieSchemeMiddleware`, `domainErrorsMiddleware`, the host allow-list, security headers, request logger, response cache, request dedup, compression, per-path CORS credentials, CORS via `isRequestOriginAllowed`, request body limit, OpenAPI docs, client IP, rate limit, API router, the 1.6 compat routes, metrics, then the bundled web UI wildcard. Domain errors are mapped to structured responses; user-facing messages stay in the client.

Compression is a global `mapResponse` hook that serializes a JSON body once to measure it; Elysia serializes the same body again for the wire. The duplicate stays because `MapResponse` only accepts `Response | void`, and returning a `Response` makes Elysia re-wrap it. The rejected alternatives and their measurements are recorded under A9 in `TODO.md`.

Shutdown order is the `shutdownSteps` list in `src/index.ts`, with per-step budgets and a global last-resort timer; `docs/lifecycle.md` records every step and why it sits there. Streaming closes before realtime so session-ended frames still reach a live realtime service, playback-progress flushes coalesced heartbeat positions after streaming, plugins unload while the database is still open, and the database closes last. Writes invalidate caches only after commit; timers are `.unref()` and cleared at shutdown.

## Plugin runtime

Everything core lets a plugin observe or change goes through `system/extensions/`:

- `plugin.events.ts` — `pluginEventBus.publish(name, payload)`: after something happened, fire-and-forget, time-boxed per handler.
- `plugin.hooks.ts` — `pluginHookBus.run(name, candidate)`: before core acts. Each hook receives a frozen candidate and returns a replacement; `rejectPluginHook()` stops the action. To open a hook point, add its candidate type to `PluginHookCandidates` and call `run` at the point where core is about to act; the call site validates the result because only it knows which fields a plugin may change.
- `plugin.access.ts` — `pluginAccessBus.check(context)` for allow/deny decisions (stream access today).

`plugins/lifecycle/` owns the manifest, loader, registry, manager, installer, host factory and UI contributions. `plugins/capabilities/` implements `host.*` (metadata, media, http, storage, artifacts, ffmpeg, jobs, markers, provider). `plugins/catalog/` owns catalog manifest, archive validation and extraction guards. `plugins/runtime/worker/` is the worker-per-plugin runtime: one killable Worker per plugin, the real host on the main thread, and an RPC bridge for host calls, callbacks, log lines and byte streams. Plugins reach data through **services, never repositories**, so a plugin write passes the same checks, events and hooks as a core write. The loader selects the hosting per plugin: in-process Bun ESM by default, or a Worker when the plugin's manifest declares `isolation: "worker"` and the administrator's `plugins.isolation` setting allows the opt-in (`in-process` forces every plugin back into the server process). A worker-hosted plugin imports from its stable package path - a fresh isolate has a fresh module registry, so the UUID mirror that defeats the in-process ESM cache is not materialized - and its Worker is terminated on unload, on load failure or timeout, and at shutdown, so the module graph is reclaimed instead of retained. The capability gate still only covers `host.*`; global `fetch`/fs/process/env are reachable in both hostings, so a Worker is a fault boundary, not a security boundary - treat plugins as admin-equivalent. 1.4.0 adds trust tiers, manifest v2, version negotiation and a sandbox spike with a hardened in-process fallback; that is a target, not the current state. The planned hook call sites are in `reelvault/TODO.md` Part 2.

## Data ownership

The schema, relation graph and migrations live in `src/integrations/drizzle-orm/`. A new table referencing another table adds both sides of the relation to `relations.schema.ts` in the same change. Schema changes go through `bun run db:generate --name "<version>_release"`; never `db:push`, never hand-write or edit a migration. There is exactly **one unreleased migration folder**: until the release is tagged, delete and regenerate that same folder for every schema change. A tagged migration is frozen. `bun run lint migrations` fails when the schema changed without a migration.

Each entity has one repository inside its domain folder in `repositories/` (ADR 0011): `repositories/<domain>/` mirrors the service domain that owns the tables, `*.repository.ts` and `*.reader.ts` at the domain root are its public surface, and internals (writers, mappers, utils) sit beside them. Simple relation reads live under `catalog/metadata-relations/`, shared domain writers such as `provider-entity-sync.writer.ts` stay in their domain, and code used by two or more domains goes to `repositories/shared/` only when it knows no domain. Large cross-entity reads, e.g. recommendations, live in `*.reader.ts` and return DTOs. There are no loose files in the repository root. A repository type a consumer reads is declared in the repository; consumers are typed from the repository return type, never from a hand-written interface with optional fields. A projection (`parseFields({ fields: "..." })`) must list every field its consumer reads. Repositories that look identical often are not: check for `findById`/`findByPrimaryId` overrides before deduplicating. HTTP concepts never reach a repository — the audit service flattens caller context before it persists.

Writes: use the Drizzle query builder and schema-bound identifiers; raw SQL is a last resort with interpolated schema identifiers and a comment. SQLite is synchronous: keep queries indexed and minimal, paginate with `findPageWithQueryMap`, chunk id lists with `mapChunked`/`forEachChunked`. No `Promise.all` inside a transaction (a rejecting member can commit after rollback); statements are awaited one after another, reads included. A cache entry is invalidated after the transaction commits. The 1.4.0 single-writer-per-table checker (stream D2) builds on this ownership; it does not move writes out of repositories.

## Where to add a change

| Task                          | Where it goes                                                                            | Checklist                                                                                                                                                                                                                                |
| ----------------------------- | ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| New route                     | `api/routes/v1/<resource>.routes.ts`, schemas in `api/schemas/`                          | Define TypeBox request/response schemas, call a service (never a repository or job enqueue directly), register the plugin in `api/routes/v1/v1.routes.ts`, add route tests; use the query contract in `docs/query-contract.md` for lists |
| New service/use case          | `services/<feature>/`: plain functions per concern plus a `<feature>.service.ts` facade  | Report through the shared `SafeExecuteContext` in `<feature>.logger.ts`; call sibling functions directly; keep no global mutable state                                                                                                   |
| New repository                | `repositories/<domain>/<entity>.repository.ts` (or `*.reader.ts` for cross-entity reads) | Own the DTO types, check for existing overrides, keep HTTP concepts out, add migration in the one unreleased folder if the schema changed; a new domain is an ADR 0011 change (guard list)                                               |
| New plugin hook point         | `system/extensions/plugin.hooks.ts` + call site                                          | Add the candidate type to `PluginHookCandidates`, call `run` just before core acts, validate the returned candidate at the call site, register a real hook in tests and unsubscribe in `afterEach`                                       |
| New plugin event/access check | `system/extensions/plugin.events.ts` / `plugin.access.ts`                                | Use the existing buses; never call a plugin directly from a route or repository                                                                                                                                                          |
| New worker                    | `workers/definitions/<area>/`                                                            | Expose the enqueue helper from the definition; features import that helper; if the handler needs the feature back, use a lazy `await import(...)`; enqueue through `enqueueWithOperation`                                                |
| New module/engine             | `modules/<engine>/`                                                                      | Start it from the owning service or worker; register lifecycle/providers in `src/index.ts`; kill spawned processes at shutdown                                                                                                           |
| New plugin capability         | `plugins/capabilities/`                                                                  | Export through the host factory, validate arguments, keep the capability gate and audit path; no repository or DB imports                                                                                                                |
| New supervisor                | `system/`                                                                                | Never import upward; register callbacks from `src/index.ts`; `.unref()` timers and add a shutdown step                                                                                                                                   |

If no folder fits, ask the user instead of creating one. Naming: `<subject>.<role>.ts`, reusing the role suffixes listed in `../AGENTS.md`; no new suffix without asking.

## Related documents

- `../AGENTS.md` — rules enforced by tools, tests, lifecycle, naming, migrations.
- `lifecycle.md` — boot phases, shutdown steps, ownership rules for long-running components, and the add/evolve/remove checklist.
- `query-contract.md` — the 1.4.0 query/list contract (target).
- `agent-workflow.md` — worktrees, ownership, gates, SDK sync and merge order for parallel agents.
- `security.md` — controls present in this tree and the remaining 1.4.0 gaps.
- `media-server-patterns.md` — external research on Jellyfin/Plex/Emby patterns and what ReelVault adopts.
- `../../AGENTS.md` — repo map, decision tree, DoD and human gates.
- `.agents/skills/` — `rv-contract-sync`, `rv-query-filter-design`, `rv-agent-parallel-work`, `rv-migration-release`.
