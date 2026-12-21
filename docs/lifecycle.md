# Lifecycle: the server and the code that runs in it

This is the invariant checklist behind `src/index.ts`. It has two halves: what a long-running component must do while the process lives (**runtime**), and what a feature must do while the codebase lives (**development**).

The ordered shutdown list in `src/index.ts` is deliberate and stays explicit (D-001 in `docs/architecture.md`). This document does not replace it: it records why each step is there, and what a new step must bring.

## Runtime lifecycle

### Boot phases

`src/index.ts` runs these in order; each one needs the state the previous one set up.

| #   | Phase           | What it establishes                                                                                                            | Where                      |
| --- | --------------- | ------------------------------------------------------------------------------------------------------------------------------ | -------------------------- |
| 1   | Storage         | Database directory, pending migrations, pre-migration backup                                                                   | `prepareDatabaseStorage`   |
| 2   | Settings        | System settings cache, log level, profile policy defaults                                                                      | `loadRuntimeSettings`      |
| 3   | Runtime storage | Data directories, stale update scratch                                                                                         | `prepareRuntimeStorage`    |
| 4   | Database state  | Restore marker, derived columns, media/metadata stats, Better Auth listeners, update history                                   | `prepareDatabaseState`     |
| 5   | Dependencies    | FFmpeg/FFprobe capabilities, first-run status, cookie/origin/contract warnings                                                 | `checkDependencies`        |
| 6   | Providers       | Streaming lifecycle, allocator/stream/worker providers, rescue callbacks, catalog invalidation, realtime authorizer            | `registerRuntimeProviders` |
| 7   | Services        | Plugins, resource allocator, rescue monitor, event-loop blocker, trickplay upgrade, workers, downloads, watchers, update check | `startServices`            |
| 8   | HTTP            | `createHttpApp()`, `app.listen`, systemd watchdog, LAN discovery                                                               | after `setupServer`        |

A phase that fails before HTTP stops the process with a logged error and a bounded log flush. A phase after `app.listen` must either be awaited (and able to fail loudly) or be a detached, self-logging task. The worker scheduler starts its timer with the other services; its first trigger pass runs detached after `app.listen` and is drained by the `workers` shutdown step before the database closes (a minute-tick pass already in flight is not - pre-existing). The census snapshot warm needs no shutdown step: it only fills a read-only memo.

### Shutdown order

Steps run in array order. Each step has its own budget; the global timer is the sum plus headroom, so one slow step cannot skip FFmpeg, plugins or the database close.

| #   | Step                      | Stops                                            | Why here                                                                                                                                                      |
| --- | ------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `systemd-watchdog`        | READY/heartbeat                                  | The watchdog window must stop before the slower steps, or a normal restart looks hung.                                                                        |
| 2   | `streaming`               | Transcode and playback sessions                  | Ends sessions while realtime is still live to emit session-ended frames and plugin events.                                                                    |
| 3   | `playback-progress`       | Coalesced heartbeat positions                    | The last positions exist only in memory; flush after streaming (its end events flush their own) and before the database closes.                               |
| 4   | `notification-deliveries` | Durable notification delivery poller             | Stop the poller and finish the drain in flight while realtime, plugins and the database are still open; unsent rows stay pending and drain on the next start. |
| 5   | `realtime`                | WebSocket connections                            | `app.stop()` waits for open sockets; a connected events socket never closes on its own, so tell clients first.                                                |
| 6   | `discovery`               | LAN discovery                                    | A phone must not be sent to a server that has stopped accepting connections.                                                                                  |
| 7   | `http`                    | Bun server / open sockets                        | Forceful fallback closes remaining sockets on timeout.                                                                                                        |
| 8   | `library-watchers`        | `fs.watch` and reconciliation                    | No scans start after the workers stop.                                                                                                                        |
| 9   | `resource-allocator`      | Capacity timers and state                        | Nothing allocates after the workers drain.                                                                                                                    |
| 10  | `system-resources`        | Host resource probe                              | Its data is no longer needed.                                                                                                                                 |
| 11  | `server-rescue`           | Rescue watchdog                                  | Must not requeue work while workers are stopping.                                                                                                             |
| 12  | `event-loop-blocker`      | Event-loop lag detector                          | Last diagnostic to stop; it observes the steps above, including the concurrent timer-stop group.                                                              |
| 13  | `workers`                 | Scheduler, pools, running jobs                   | Queued writes finish before the database closes.                                                                                                              |
| 14  | `xml-parse-pool`          | Pooled XML sidecar parse workers                 | Ingest and requests are stopped; pending parses reject instead of outliving the pool. Workers are `unref()`'d while idle.                                     |
| 15  | `sidecar-artwork`         | Batched artwork writes                           | Ingest completions queue this in a short batch; flush after workers.                                                                                          |
| 16  | `download-sweeps`         | Retention sweeps                                 | They query the database, so they stop before it closes.                                                                                                       |
| 17  | `ffmpeg`                  | Every tracked FFmpeg/FFprobe process             | Last process kill before plugin teardown.                                                                                                                     |
| 18  | `plugins`                 | `onDisable`/`onUnload`/`dispose`, plugin Workers | Plugins get their teardown while the database is still open; every Worker is terminated even when a hook misses its budget.                                   |
| 19  | `bulk-download-pool`      | Idle bulk-download sockets                       | HTTP and workers have stopped, so no download is in flight; the sockets self-expire in 30 s regardless.                                                       |
| 20  | `sidecar-sync`            | Queued/running sidecar rewrites                  | Keyed rewrites live only in memory; drain after plugins (their teardown can still write metadata) and before the database closes.                             |
| 21  | `database`                | SQLite connection                                | Nothing writes after it.                                                                                                                                      |
| 22  | `instance-lock`           | Single-instance pid lock                         | Held across the whole shutdown so a replacement cannot touch the database while this closes; a crash leaves it for stale takeover.                            |

Steps 8–11 (`library-watchers`, `resource-allocator`, `system-resources`, `server-rescue`) run concurrently: each only stops its own timers/watchers (the allocator flushes one metrics row before the database closes), keeps its own budget, and the group settles before step 12. Every other boundary stays sequential.

Plugin Workers have no separate step: a worker-hosted plugin runs its `onDisable`/`onUnload` inside the `plugins` step, so terminating it earlier would skip the hooks it exists for. The step terminates each Worker after those hooks, and kills one whose unload was abandoned at its deadline instead of letting it run on; termination is synchronous, so the step stays bounded even when a hook hangs. A Worker is a fault boundary, not a security boundary: plugin code in it keeps the same process privileges as in-process code.

### Ownership rules for a long-running component

Every timer, socket, child process, watcher and bounded cache answers these before it merges:

1. **Owner** — which module creates it and which module stops it.
2. **Start** — called from the composition root, a service, or a worker; never from module scope on import.
3. **Stop** — a `shutdown()`/`stop()`/`close()` that is idempotent, and a shutdown step or a parent that owns it.
4. **Timer** — `.unref()` where the timer must not hold the process open, and cleared on stop.
5. **Await** — a write that a response or the next request depends on is awaited; only self-logging best-effort work is detached.
6. **Cache** — bounded (TTL or LRU with named constants), invalidated after the writing transaction commits.
7. **Abort** — request work threads `request.signal` and uses `timeoutSignal` when it also needs a deadline.
8. **Process** — FFmpeg/FFprobe always through `runTracked`.

A new step in `shutdownSteps` also gets a row in the table above. The array is the source of truth; this table is the review record.

## Development lifecycle

### Adding a feature

1. Pick the domain: it must already exist in `services/`, `repositories/` and `integrations/drizzle-orm/schemas/`. If none fits, ask before creating one (ADR 0011 for a repository domain).
2. Schema and migration first: `bun run db:generate --name "<version>_release"`, one unreleased migration folder.
3. Repository in `repositories/<domain>/`; readers for cross-entity reads; tests next to the subject.
4. Service in `services/<domain>/`; plain functions per concern plus a facade; no global mutable state.
5. Route in `api/routes/v1/` (or `api/routes/admin/`), TypeBox schemas, service only.
6. Worker definition if it runs in the background, with the enqueue helper exported and `enqueueWithOperation`.
7. Extension points only through `system/extensions/`; plugin capabilities only through `plugins/capabilities/`.
8. Long-running pieces: apply the ownership rules above and add the shutdown step.
9. `bun run format`, `bun run lint`, `bun run test`; update `CHANGELOG.md` for a behavior change.

### Evolving a feature

- The public surface of a domain is its `*.repository.ts`/`*.reader.ts` (and the service facade). Rename and move internals freely; change the surface with a codemod and a test run.
- A new consumer of another domain's internal file is a signal: either the file is public (move it to the domain root) or the shared part moves to `repositories/shared/` (two or more domains, no domain knowledge).
- One behavior, one test file, in the folder that owns the code.

### Removing a feature

Delete every layer in the same change: route and its schema, service, repository domain (if unused), worker definition, plugin capability, tests, SDK surface, docs and the TODO entry. `knip` reports what is left; the guard reports an empty repository domain.
