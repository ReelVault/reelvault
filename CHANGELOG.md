# v1.0.0

### Features

- **API keys for integrations** — create scoped keys (`read_only` / `full`) in the admin panel, authenticate via `x-api-key`, expiration and last-used tracking, full audit trail. OpenAPI stays public.
- **Multi-episode files** — a file named `Show S01E01-E03.mkv` now imports as **one library entry per episode**, so watch progress, resume and playback work per episode. Range names (`S01E01-E03`, `1x01-03`, `01-03`) are recognized; copy suffixes like `_001` are no longer mistaken for episodes; scans self-heal range files that were imported with missing episodes.
- **Per-library metadata language** — optionally fetch titles, overviews, season and episode names in a chosen language for a single library, overriding the provider's own language.
- **Notification channels (plugin capability)** — plugins can now deliver notifications (webhooks, messengers) via `host.notificationChannels`; enriched `notification.created` events with title/message/link. Ships with a reference `notify-webhook` plugin.
- **Notification routing and a signed core webhook** — administrators can enable an HTTPS webhook and choose which notification types it receives; critical server notices are always routed. Deliveries are signed with a secret stored encrypted at rest, refused for private-network targets, redacted in logs and stripped of the notification's raw data blob. Plugins cannot mint security or critical notification types.
- **Per-library provider priorities** — override the global metadata-provider order for a single library.
- **Database restore from the admin panel** — restore a backup with confirmation; the server shuts down and restarts into the restored snapshot.
- **New server settings** — enforce 2FA on login, watched-history retention, backup retention count, analytics window, custom scanner video extensions and ignore patterns, session lifetime, login rate-limit tuning, global rate-limit tuning.
- **Per-user session policies** — administrators can set a session lifetime and an idle timeout for an account. Both are capped by the server-wide lifetime, idle is measured from the last session use on every request including cached ones, and changing a policy signs out that account's existing sessions.
- **Scheduled database backups** — weekly backup worker alongside the existing manual backups.
- **Plugin server-version floors** — catalog entries and `plugin.json` may declare `minServerVersion`; older servers refuse the install with a clear `plugin.server_too_old` error instead of breaking at runtime.

### Fixes

- Next-episode suggestion could return the episode currently being watched (and broke "play next" in both web and mobile).
- Renaming a profile onto an existing name returned a raw 500 — now a proper 409 with a translated message.
- Scene `sample.*` files bundled next to movies were imported as a bogus second version of the film; they are now skipped like dot-files.
- Correct profile auth status codes (PIN modal), worker category coverage, and admin error masking.

### Performance

- Library listing: cold path **472 ms → 47 ms** (in-memory path-stats matching replaces correlated SQL).
- Admin resources payload **525 KB → 76 KB** with bounded history; log endpoints serve incrementally parsed tails (search **9 ms → 0.6 ms**).
- New `created_at` indexes for media files and worker jobs; watched-history analytics and insights use aggregate-then-join plans (~2× faster at 100k rows); resource metrics retention enforced (92k → 3.4k rows).
- Static file serving **~3.4× faster** (Bun.file with Range support), HLS segments served immutable, nginx sendfile/http2 tuning, adaptive resource limits.

### Internal

- Major service-layer refactor (cycle breaking, database layer decoupled from server config, websocket protocol extracted), dead-code rules re-enabled, pre-release migrations squashed into a single `release_1_1_schema`, ships with `@reelvault/sdk` 1.1.1.

# v1.1.0

> [!WARNING]
> **Updating from v1.0.0 or v1.1.0 requires a manual step.** Those releases shipped with a bug that prevented the built-in updater from installing anything (archive installs were misdetected as `"dev"`). The in-panel updater works **from this version onward** — to reach v1.1.1, run the v1.1.1 installer over your existing installation (it preserves `data/`, `settings.env` and `web/`).

### 🐛 Fixes

- **Panel-driven updates were refused on archive installs** — the install root was computed from the wrong module directory level, so environment detection reported `"dev"` instead of `"archive"` and every install failed with `update.install_unsupported_install_type` (v1.0.0 and v1.1.0).
- **Update extraction failed on server releases** — archives ship `node_modules/.bin` as relative symlinks, which the tar extractor rejected as unsupported. Symlinks are now validated (relative targets must stay inside the extraction root) and created after all regular entries have landed; absolute, target-less and out-of-tree links remain rejected.
- **Server could not boot after an update swap** — permission bits were not restored from the tar headers, so `start.sh` and the bundled `bun` binary lost their executable bit.
- **`start.sh` failed on a bare `settings.env`** — `$APP_BUN_FLAGS` was expanded without a default under `set -u`; it now defaults to empty.

# v1.2.0

## Features

- **Watchlist hydration** — `GET /me/watchlist?hydrate=true` now returns full metadata cards in one request instead of a list → metadata request waterfall.
- **Batch playback suggestions** — `GET /me/playback-suggestions?metadataIds=` handles up to 50 metadata IDs in one request.
- **Admin dashboard view** — added `GET /admin/dashboard-view`, combining dashboard stats, libraries, worker operations, audit feed, error logs and update status.
- **Stable remote-access check codes** — checks now return structured `{ id, ok, code, params }` results so the client can handle translations consistently.
- **Audit-log retention** — added `system.database.auditRetentionDays` (default `180`; `0` = unlimited) with daily indexed cleanup.
- **Worker progress over WebSocket** — live progress is now delivered through throttled `worker:progress` events instead of polling.
- **Configurable log level** — `LOG_LEVEL` now supports `trace`–`fatal` (default `info`); the debug log file is created only for `debug`/`trace`.

## Fixes

### Database & data integrity

- **Multi-episode files** — replaced the incorrect unconditional unique index with the partial `media_files_path_unlinked_unique` index, restoring range-based media files.
- **Over-long episode ranges** — scanner and processor now share the same episode-range limits, preventing files such as `S01E01-E99` from being re-added on every scan.
- **Profile-less playback progress** — affected endpoints now consistently return `401 auth.profile_required` instead of `404`.
- **Playlist generation timeouts** — typed `playlist_generation_timeout` errors now replace generic `500` responses.
- **Admin-killed sessions** — terminated admin sessions can no longer be recreated.
- **Playback diagnostics** — restored `tonemapped` and `toneMapMethod` to the session projection.
- **Media-audit match score** — audit now uses `metadata.minMatchScore` instead of a hardcoded `0.65`.
- **Resumed operations** — retention now applies only to terminal operations, and resuming an operation clears its retention deadline.
- **Job cancellation counters** — cancellation state changes and counter updates now run in one transaction.
- **Deduplicated enqueues** — losing operations are removed instead of remaining as empty `pending` operations; fully deduplicated metadata refreshes return `409 admin.metadata.refresh_in_progress`.
- **Scheduled jobs** — failed enqueues no longer advance the deadline, so the next scheduler tick retries them.
- **Provider junctions** — removed the incorrect unique `provider_id` constraint while keeping the composite primary key for duplicate-pair protection.
- **Large operation resume** — all cancelled jobs are now restored using id-cursor pagination, with the operation total set before re-enqueueing.
- **Orphan metadata purge** — switched to id-cursor pagination, rechecks orphan status before deletion, and reports actual deleted rows.
- **Range-file retries** — retries now run missing sidecars, trickplay, analysis and plugin events for every range target.
- **Notification writes** — chunked notification and retention changes are now atomic transactions.
- **Stable pagination** — operations, jobs and relevant cleanup sweeps now use deterministic ID tie-breakers.

### Authentication, profiles & access control

- **Private response cache** — cache and request-dedup keys now include `x-api-key`; GET and HEAD are also kept separate.
- **Protected playback artifacts** — access-controlled artifacts are now `Cache-Control: private`.
- **Quick-connect PIN profiles** — paired devices now receive the correct profile PIN fingerprint for both pairing and voucher flows.
- **API-key PIN bypass** — machine credentials now go through the same profile PIN check as other credential types.
- **Server settings validation** — invalid values now fail with `admin.settings.invalid_value` instead of silently replacing stored values with defaults.
- **Cancelled streaming sessions** — late ffmpeg attach and EOF can no longer revive a cancelled session.
- **Stale download recovery** — interrupted downloads are reconciled at startup; missing sources fail immediately and exhausted retries become failed jobs.
- **Avatar cleanup** — replacing an avatar now removes the previous image when it is no longer referenced.

### Media, playback & subtitles

- **Video-only files** — audio mappings are now optional (`0:a:0?`), allowing silent files to play and download.
- **Remembered audio tracks** — playback decisions now describe the track that is actually mapped, avoiding codec mismatches after resume.
- **Subtitle updates** — changing a subtitle invalidates extracted VTT and cached list/detail responses and removes replaced external files.
- **Streaming logs** — playback logs now use the worker `operationId`, falling back to the session ID only when necessary.
- **Seek activity** — unbuffered seeks now refresh session activity so paused clients are not reaped mid-seek.
- **ffmpeg shutdown** — process-exit waits are bounded, preventing stuck processes from blocking release/shutdown forever.
- **Keyframe probes** — aborted probes are no longer cached as “no keyframe”.
- **Trickplay timestamps** — timestamps are now generated from whole milliseconds, preventing invalid `00:00:60.000` output.
- **Playback suggestions limit** — `/me/playback-suggestions` now enforces its documented 50-ID limit.
- **Image rewrites** — in-place optimized-image changes immediately invalidate source-version caches.
- **Windows image cache** — cache keys no longer contain the invalid NTFS `:` character.
- **Conditional requests** — `If-None-Match: *` and multi-value validators now work correctly, and `304` responses retain validation headers.
- **Compression negotiation** — `q=0` refusals and exact encoding tokens are now handled correctly.

### Scanner & libraries

- **Partially unmounted libraries** — unreachable library roots now block the entire removal phase instead of deleting records from a partially unavailable share.
- **Library language changes** — metadata-language overrides are invalidated immediately after editing.
- **Missing-translation flag** — omitted provider flags no longer reset an existing `hasMissingTranslation` value.
- **Deleted subtitles during scans** — sidecar candidates are existence-checked before import.
- **Episode merge matching** — merges now match by season, episode type and number instead of number alone.
- **Escaped search terms** — `%` and `_` are now treated literally across all relevant search paths.
- **Sidecar-first scans** — `.reelvault.nfo` movie/series/season/episode snapshots are now used as a fallback; standard `.nfo` files still take priority.
- **Semver prereleases** — versions such as `2.0.0-rc.1` now correctly sort below `2.0.0`.
- **Unwatchable paths** — watcher failures are exposed through `getUnwatchablePaths()` and reported to administrators once per failure episode.
- **Watcher fallback** — paths without working filesystem watchers are automatically rescanned using `scanning.watcherFallbackIntervalMinutes` (default `30`, `0` disables it).
- **Manual plugin directories** — plugin upgrades now preserve existing directory names, remove stale duplicates and resolve IDs through the lockfile first.
- **Adaptive transcoding threads** — concurrent transcodes now divide the configured thread budget correctly; a single transcode receives the full budget.
- **Streaming archive extraction** — plugin/server archives are processed entry-by-entry instead of fully buffered in memory, reducing peak memory use and retaining path/type safety checks.
- **Plugin uninstall safety** — the package is removed before its data, preventing a failed uninstall from leaving an installed-but-empty plugin.
- **Plugin notification channels** — channels registered during `setup()` now work; duplicate IDs produce a clear error.
- **Plugin reloads** — worker unregistration now waits for cancellation before a reload can enqueue fresh jobs.
- **Worker-history purge** — operation-owned jobs are preserved while their operation is active.
- **Retried jobs** — progress, start time and result are reset when a job enters its retry backoff.
- **Provider-independent scans** — internal scan operations no longer load provider-priority overrides when unnecessary.
- **Removal-guard deduplication** — shared range-file paths are checked only once.
- **Concurrent cleanup events** — stale-media notifications are emitted concurrently.
- **Sidecar root resolution** — library roots are resolved once per sidecar batch instead of once per media file/episode.
- **Season/episode parsing** — repeated parsing is memoized.
- **Temporary trickplay files** — ownership and rollback are now handled centrally.
- **Scanner matching** — ignore-pattern and video-file detection avoid repeated path/extension work.

### Plugins, workers & operations

- **Failed plugin enqueues** — rollback now removes pending jobs by operation ID before deleting the operation.
- **Plugin artifact quotas** — external media cleanup invalidates cached plugin totals, and concurrent writes are serialized around quota checks.
- **Plugin catalog loading** — repository loading is concurrent instead of serial.
- **SDK shim initialization** — warm plugin loads avoid repeated setup.
- **Runtime mirroring** — filesystem overhead for large plugin trees is reduced.
- **Artifact quota calculation** — totals are aggregated without repeatedly walking individual files.
- **Event emission** — `emit` without subscribers returns earlier.
- **Trickplay enqueueing** — generate-all enqueue overhead is reduced without changing generation itself.
- **Worker deadlines** — trigger-less workers no longer perform no-op `UPDATE`s.
- **Worker scheduler** — scheduler writes are batched into multi-row upserts.
- **Worker counters** — claim counters are aggregated per operation.
- **Cleanup jobs** — retention and stale/plugin-artifact cleanup use batched deletes.
- **Session reaper** — active-job checks use one chunked query per sweep.
- **Worker progress fan-out** — progress/completion events are sent only to admin WebSocket connections.
- **Realtime backpressure** — dropped WebSocket messages are detected; repeatedly dropping connections are closed so clients can reconnect and resynchronize.
- **Worker progress delivery** — client polling is replaced with throttled WebSocket broadcasts; database write frequency is unchanged.
- **Event-loop monitoring** — idle sampling is reduced from every 100 ms to every 1 s.

### Other fixes

- **Read-then-write SQLite transactions** — affected operations now use `BEGIN IMMEDIATE` to avoid `SQLITE_BUSY_SNAPSHOT`.
- **Notification registration** — plugin IDs are bound before `setup()`.
- **Plugin job cancellation on reload** — old workers finish cancellation before the new plugin starts scheduling work.
- **Audio/download lifecycle** — missing audio streams no longer cause ffmpeg failures.
- **Artwork/avatar cache invalidation** — changed sources are invalidated immediately.
- **Log-tail cache** — rotation, truncation and size-cap changes invalidate stale windows before rebuilding.
- **Audit parsing** — repeated status checks reuse parsed results.
- **Production logging** — default logging is now `info`, with debug files created only for `debug`/`trace`.
- **Notification update semantics** — `read:false` is respected and already-read notifications can be updated without a false `403`.
- **Range-file media rematching** — duplicate metadata conflicts now merge movie/episode references before deleting duplicates, preventing cascaded file/history deletion.
- **Playlist/session teardown** — bounded waits prevent stuck ffmpeg processes from wedging shutdown.
- **Library scans** — scanner and processor now use consistent range targets and retry missing post-create side effects.
- **Download recovery** — stale rows are re-enqueued or failed according to source availability and retry budget.

## Performance

The performance work focuses on reducing unnecessary database work, request waterfalls, filesystem operations and repeated per-item processing.

### Database & queries

- **Selective projections** — `?fields=` now selects only requested root columns.
- **Cheaper existence checks** — indexed reads and `EXISTS ... LIMIT 1` replace unnecessary full-row/count work.
- **Index cleanup** — removed redundant prefix indexes and added targeted covering indexes for scanner pagination, downloads, sorting, workers and `created_at` queries.
- **Provider junction lookups** — restored non-unique `provider_id` indexes; 200 lookups on 200k rows dropped from 956 ms to 2 ms (~447×).
- **Incremental statistics** — post-scan `PRAGMA optimize` replaces synchronous full `ANALYZE`; the full analyze remains in daily cleanup.
- **Paginated library statistics** — large per-path scans now use 5,000-row keyset pages, reducing transient heap from 55.3 MB to ~10 MB on a 300k-file library.
- **Streamed catalog scans** — audit/full-refresh workers page IDs instead of loading the full catalog; peak heap dropped from 33.7 MB to 1.5 MB on 300k files.
- **RAM-aware SQLite temp storage** — low-memory hosts use file-backed temp storage and smaller mmap settings; a 2M-row `GROUP BY` dropped RSS growth from 61 MB to 3 MB.
- **Cached worker/trickplay stats** — expensive whole-catalog/grouped stats use short 5 s TTL caches.
- **Batched writes and cleanup** — scheduler writes, worker counters, retention cleanup and catalog refreshes use batched statements.
- **Reduced relation queries** — next-episode and stream-preference resolution now use fewer queries.
- **Cached aggregate counts** — frequently requested admin/collection counts use short-lived caches.
- **FTS maintenance** — repeated title updates create less FTS5 segment growth.

### HTTP & middleware

- **Request-path reuse** — route classifiers reuse the already-parsed pathname.
- **Cached origin/security data** — dynamic origin rules, PIN fingerprints and HKDF secrets are memoized; IPv4 range masks are precomputed.
- **Fewer filesystem checks** — security headers avoid unnecessary `stat` calls on API/plugin/health requests.
- **Batch endpoints** — watchlist hydration, playback suggestions and the composite admin view eliminate client-side request waterfalls.
- **Compression fast paths** — cheap response/content-encoding checks run before full negotiation.
- **Faster header parsing** — single-token `Accept-Encoding` and single-validator `If-None-Match` cases use fast paths.

### Scanner & media processing

- **Memoized parsing** — repeated season/episode extraction and ignore-root normalization are cached.
- **Batch sidecar processing** — roots and ignore patterns are resolved once per batch/root.
- **Concurrent cleanup events** — stale-media plugin notifications no longer wait on handlers one-by-one.
- **Streaming trickplay writes** — sprites are streamed from `BunFile` instead of buffered in memory.
- **Image-cache eviction** — write-order tracking avoids repeated `readdir`/`stat` sweeps; steady-state eviction performs 0 filesystem `stat` calls.

### Plugins & artifacts

- **Concurrent plugin loading** — repository catalogs load in parallel.
- **Cheaper plugin runtime setup** — warm SDK shims avoid repeated initialization.
- **Faster mirroring** — large plugin trees require fewer filesystem operations.
- **Faster quota totals** — artifact totals are aggregated without repeatedly walking files.
- **Cheaper events** — events without subscribers return faster.
- **Faster trickplay enqueueing** — enqueue overhead is substantially lower.

### Logging & caching

- **Logger sanitizer fast path** — benign strings skip deep cloning (~2.2× faster); credential-bearing records retain the safe path.
- **Cache invalidation** — artwork and log-tail caches invalidate immediately when their sources change.
- **Cached audit parsing** — repeated audit status polls reuse parsed results.
- **Lower default log volume** — default `info` logging reduced a 3,000-request browse workload from 1.93 MB to 0.90 MB (~53% less), with no measurable HTTP throughput change.

### Workers & streaming

- **WebSocket progress delivery** — worker progress uses throttled broadcasts instead of client polling.
- **Admin-only fan-out** — worker events are sent only to admin sockets; with 100 connections/1 admin, sends dropped from 2,000,000 to 20,000.
- **Reduced deadline writes** — trigger-less workers no longer write unchanged deadlines.
- **Lower polling frequency** — playlist start-cushion polling dropped from every 20 ms to 100 ms, reducing reads ~100 → ~20 per start.
- **Lean ffmpeg logs** — streaming/transcode runs use `warning -stats`; a 120 s 1080p operation log dropped 6,374 → 3,972 bytes (~38%).

## Performance benchmarks

Representative end-to-end and database measurements. Timed values are p50 unless stated otherwise; HTTP results are medians from three alternating runs.

| Area     | Benchmark                                      |           Before |        After |     Change |
| -------- | ---------------------------------------------- | ---------------: | -----------: | ---------: |
| HTTP     | Health, c=50 — throughput                      |     24,896 req/s | 30,440 req/s |   **+22%** |
| HTTP     | Health, c=100 — throughput                     |     24,898 req/s | 32,341 req/s |   **+30%** |
| HTTP     | Health, c=100 — p50 latency                    |          3.74 ms |      2.92 ms |   **-22%** |
| HTTP     | Smart-play, 50 IDs — statements                |              151 |            4 |   **-97%** |
| HTTP     | Smart-play, c=10 — throughput                  |        750 req/s |  2,250 req/s |  **+200%** |
| HTTP     | Smart-play, c=10 — p95 latency                 |          18.9 ms |       6.4 ms |   **-66%** |
| DB       | Metadata page of 24 — prepared statement       |          0.08 ms |      0.05 ms |   **-37%** |
| DB       | `findTypeById` — prepared                      |          0.05 ms |      0.01 ms |   **-80%** |
| DB       | `findProgressUpdateData` — prepared            |          0.05 ms |      0.01 ms |   **-80%** |
| DB       | Recently-added ranking, 20k titles             |          19.2 ms |       8.6 ms |   **-55%** |
| DB       | Collections page — grouped count               |          2.94 ms |      0.82 ms |   **-72%** |
| DB       | Catalog refresh — changed seasons + episodes   |         48 stmts |      2 stmts |   **-96%** |
| DB       | Redundant prefix indexes                       | 10 B-trees/write |            0 |  **-100%** |
| Workers  | Trigger-less deadline rewrite                  |     1 UPDATE/min |            0 |  **-100%** |
| Sidecars | Saving 20 episode files — lookups              |        ~44 stmts |            2 |   **-95%** |
| Sidecars | Artwork export — unchanged source + target     |         18.95 ms |      0.02 ms | **≈-100%** |
| Scanner  | `isVideoFile`, 1,000 lookups                   |          0.65 ms |      0.10 ms |   **-85%** |
| Scanner  | `matchesIgnorePattern`, 500 paths × 3 patterns |          0.86 ms |      0.21 ms |   **-76%** |
| Plugins  | Catalog cold load, 3 repositories              |         300.8 ms |     100.3 ms |   **-67%** |
| Plugins  | Runtime mirroring, 2,000 files / 50 dirs       |         28.05 ms |       6.2 ms |   **-78%** |
| Plugins  | Artifact quota totals, 1,000 files             |         10.10 ms |      1.13 ms |   **-89%** |
| Plugins  | Trickplay generate-all enqueue                 |      183 µs/file |   17 µs/file |   **-91%** |
| Admin    | Log-tail poll after 3 s idle                   |          7.94 ms |      0.31 ms |   **-96%** |

## Additional measurements

Smaller benchmarks are kept separately so the main table stays focused:

- `findRootsById`: **-50%**
- `upsertProgress`: **-50%**
- `findNumberingModeById`: **-83%**
- `findMediaFileWithMetadata`: **-50%**
- Admin audit count with 10 s cache: **-73%**
- Worker operations count with 10 s cache: **-76%**
- Sessions count with 10 s cache: **-75%**
- Recently-added ranking, 5k titles: **-25%**
- Projected people list: **-50%**
- Projected episodes list: **-38%**
- FTS5 segment table after 1,000 title updates: **-23%**
- Media default flag swap: **-33%**
- Active-job snapshot: **-50%**
- Pending-job cancellation: **-50%**
- Playlist cushion polling: **-67%**
- Narrow library field reads: **-50%**
- `getScanFindings` without provider-priority overrides: **-33%**
- Episode NFO read: **-44%**
- Subtitle import for three sidecars: **-67–78%**
- Scanner `scanPaths` classification, 5,000 files: **-29%**
- Sidecar subtitle discovery for 24 episodes: **-52%**
- SDK shim initialization: **≈-100%**
- Plugin event emission without subscribers: **-85%**
- Local artwork staging, 20 MB: **-39%**
- Audit report parsing on repeated status polls: **≈-100%**
- Profile PIN fingerprint memoization: **-81%**
- HKDF secret-key derivation memoization: **-99.4%**
- Trusted-origin pattern cache with dynamic origins: **≈-100%**
- Trickplay end-to-end generation: **≈0%**, confirming that enqueueing improvements did not artificially improve the actual generation workload.

# v1.2.1

### Features

- **Trickplay storage stats** — `GET /admin/trickplay/stats` now returns `storageBytes` and `storageBudgetBytes` (the effective core artifact budget) alongside coverage counts, powering the admin usage card.
- **Periodic library rescan** — added `scanning.scheduledScanIntervalHours` (`0` = disabled), which periodically rescans every library as a safety net for network shares where filesystem events never arrive and no watcher error triggers the per-path fallback.

### Fixes

#### Scanning & libraries

- **Generic folders used as show names** — episode files in folders such as `movies`, `downloads`, `tv`, `TV Shows`, `shows`, `series` and `seriale` could be recognized with the folder name as the show. Series recognition now falls back to the episode file's own title.
- **Interrupted scans missed new files** — cancelled/aborted scan checkpoints no longer determine the next scan's workload; every scan recomputes its work from disk.
- **Scan requests could silently no-op** — a scan requested while another was running now queues one catch-up scan after the active scan finishes.
- **Hung mounts blocked scans** — paths whose glob walk exceeds two minutes are skipped for that run instead of holding the scan task and its deduplication key until the 2 h worker timeout.
- **Hung mounts could wedge the watcher** — `stat` calls now have a 15 s deadline. Dead NFS/CIFS mounts are treated as unreliable storage rather than missing files, and watcher reconciliation can no longer remain permanently stuck.
- **Periodic rescan after restart** — scheduled-scan due-ness now comes from persisted library-scan operations instead of an in-memory timer, and recent scans are tracked per library rather than globally.
- **Periodic rescan timer errors** — database failures while checking the scheduled-rescan deadline are logged instead of becoming unhandled rejections from the detached timer.
- **Three-digit seasons** — patterns such as `Show.S012E03` now correctly resolve to season 12 instead of falling back to a movie and being skipped on every scan.
- **Unplayable imports after failed probes** — failed ffprobe results no longer create incomplete media rows that the scanner considers up to date. Such files are skipped with a `probe_failed` finding, shown under "needs attention", and retried on the next scan.
- **New titles hidden by caches** — ingesting a media file now invalidates cached `/v1/metadata` and `/v1/libraries` responses so newly discovered titles appear immediately.
- **Library/media cache invalidation** — library create/update/delete and media update/delete now invalidate affected cached list bodies; deleting a media file also clears the library stats cache.

#### Trickplay & artifacts

- **Scan trickplay operations** — scan/refresh-triggered trickplay generation now joins a single active operation per library instead of creating one operation per file. Late attaches can reopen a just-finished operation rather than leaving it terminal.
- **Built-in trickplay artifact quota** — core trickplay generation is no longer restricted by the per-plugin artifact quota. Built-in generators now use `system.artifacts.coreMaxStorageGb` (`0` = automatic: 5% of the artifacts volume, clamped to 5–100 GB, with a 1 GB minimum free-space floor). Exceeding the budget skips the file with a warning so it can be generated again after space is freed.
- **Artifact error codes** — storage-level artifact errors now use `artifact.*` codes, while plugin quota violations continue to use `plugin.artifact.quota_exceeded`.
- **Trickplay temp directories** — failed temp-directory creation now reports the actual cause instead of a later "sprite is empty" error; deleting an already-removed temp directory is no longer logged as an error.
- **Stale keyframes after file replacement** — keyframe probe buckets now include the file's size/mtime signature, preventing replaced files from using keyframes or cached failures from previous content for up to 30 minutes.
- **Stale local artwork** — missing sidecar image files now skip image synchronization with a warning instead of retrying until the job permanently fails.

#### Operations & concurrency

- **Sidecar rewrite storm** — refreshed titles no longer launch an unbounded fire-and-forget rewrite each. Syncs are coalesced per title to one in-flight run plus at most one re-run and execute under the I/O concurrency semaphore.
- **File refresh lost its technical task** — when a metadata refresh is already running, "refresh file" now reuses that operation while still scheduling the probe/marker refresh.
- **Deduplicated sweeps are observable** — refresh-all, media-audit and library-error checks now log when a request joins an already-running sweep.
- **SQLite write contention** — standalone writes no longer synchronously busy-wait on an open transaction lock. They queue on the transaction lock in JavaScript, while the missing-translation flag is written inside the season/episode transaction, preventing event-loop stalls and `database is locked` failures.
- **Cancelled downloads** — worker-cancelled downloads during rescue/shutdown now log a warning instead of an error.

#### Cache & API consistency

- **Batch cache reads** — `mget`/`getOrSetMany` now return cached `null` values instead of treating them as cache misses.
- **Profile cache invalidation** — profile-scoped ETag invalidation now matches the profile ID segment exactly instead of matching substrings.
- **Admin dashboard library relations** — `/admin/dashboard-view` now returns the full `LibraryWithRelations` contract, including `paths` and file/size statistics. This fixes dashboard cache seeding failures and missing storage breakdown data.

# v1.2.2

### Features

- **Plugins can extend the web UI Content-Security-Policy** — `plugin.json` may declare `csp` sources for `img-src` / `media-src` / `connect-src` / `font-src` / `frame-src` (plain origins only; script and style directives are never extendable). The server validates them and appends them to the SPA policy, so plugin-provided artwork and embedded players load — TMDB/OMDb poster options and YouTube trailer embeds no longer get blocked by the built-in `img-src`/`frame-src`.

### Fixes

- **Watchlist hydration was broken twice over** — `fields` + `hydrate=true` failed response validation (the projection dropped `profileId`/`updatedAt` the hydrated contract requires), and even with that fixed the response union resolved to the deep-partial projected branch first, whose normalization silently stripped every embedded `metadata` card — the page then rendered empty. `fields` is ignored while hydrating and the hydrated branch is matched first.
- **Direct `/index.html` requests missed the same-origin API marker** — only the SPA fallback injected `<meta name="reelvault-api-origin">`; a direct `/index.html` (what the PWA precache fetches) was served raw and cached for an hour, so the installed app shell fell back to the `api.*` subdomain heuristic and its API calls were blocked by `connect-src 'self'`. The HTML entry transformation now applies to direct requests too.
- **Plugin schemas could reference undeclared dialogs** — a `button` or `onMount` `openDialog` action pointing at a dialog missing from `ui.json` produced a dead button (the host silently ignores unknown dialogs). Manifest validation now rejects unknown dialog references in inline schemas and `schemaRef` files.
- **SQLite writes could freeze the server behind an open transaction** — a standalone write on the main connection busy-waited inside SQLite while a transaction held the write lock, blocking the event loop and failing with `database is locked` (observed on scan enqueues, worker cancellation and audit inserts). Every write through the main client now queues on the same in-process lock as transactions — reentrant, so nested writes and prepared statements are covered — and statements issued inside a transaction use the transaction connection instead of the main one.

# v1.3.0

## Features

### Libraries & metadata

- **Library scan progress** — `GET /libraries/scan-progress` reports libraries with queued or running scans. Progress reflects the share of enqueued work handed to ingest and refresh queues; it remains `null` while files are still being discovered.
- **Ignore scan findings** — admins can ignore files that could not be ingested and restore them later. `GET /libraries/:libraryId/scan-findings` supports a `status` filter and returns counts for both statuses; `PATCH /libraries/:libraryId/scan-findings` ignores or restores a finding.
- **Candidate matches for scan findings** — `GET /libraries/:libraryId/scan-findings/candidates?filePath=` searches metadata providers using the title and year parsed from a filename. Available only for `no_metadata_match` findings and runs on demand, never during a scan.
- **Scan all libraries and cancel scans** — `POST /libraries/scan` queues every library scan in order. `POST /libraries/:libraryId/scan/cancel` cancels queued and running scans, including path scans and catch-up passes.
- **Library path health and error-check results** — `GET /libraries/health` reports path availability, watcher coverage, stable error codes and the last scan time. `GET /libraries/check-errors/:operationId` reports the progress and results of an FFmpeg decode-error check.
- **Unified metadata match threshold** — `metadata.minMatchScore` sets the minimum accepted metadata match score (default `0.45`). The confident-match level remains `0.7`, with a `0.15` margin; review lists, mismatch audits and admin counts use a fixed threshold of `0.75`.
- **Catalog status list** — `GET /metadata/statuses` returns distinct, non-empty catalog statuses in sorted order for use in status filters.
- **Named TMDB IDs** — `[tmdbid-…]` tags in filenames, folder names or NFO files resolve the exact TMDB title before a title search. Unknown IDs fall back to searching by title.
- **Bulk metadata refresh** — `POST /episodes/bulk-refresh`, `POST /people/bulk-refresh` and `POST /media-files/bulk-refresh` accept up to 50 IDs and report individual outcomes. Episode and people refreshes run sequentially; media-file refreshes are queued and return `202`.
- **Bulk artwork refresh and image-cache purge** — `POST /metadata/bulk-refresh-images` refreshes posters and backdrops for up to 50 titles. `POST /admin/image-cache/purge` removes optimized image copies and reports removed files and bytes; originals remain untouched.
- **Bulk deletion of media files and titles** — `POST /media-files/bulk-delete` and `POST /metadata/bulk-delete` process up to 50 IDs and report each result. Active streams block deletion unless `force` is set; files on disk are not deleted.
- **Marker management and export/import** — `GET /v1/media-files/markers` supports pagination and `type`, `source` and `q` filters. `GET /media-files/markers/export` exports matching markers as NDJSON (up to 50,000); `POST /media-files/markers/import` replaces markers for the named media files after validating the entire input.
- **Subtitle search and management** — `GET /subtitles` supports database-backed `q` searches up to 200 characters. Admins can delete up to 200 subtitles with `POST /subtitles/bulk-delete` or upload external SRT, WebVTT and ASS subtitles through `POST /subtitles/upload` (up to 1 MB).
- **Subtitle provider controls** — admins can enable or disable providers using `PATCH /subtitles/providers/:providerId`. Disabled providers are not searched, and their downloads are refused with `plugin.subtitle.provider_disabled`. Provider state is returned by `GET /subtitles/providers` without browser caching.
- **Image-based subtitle handling** — embedded PGS and VobSub tracks return `subtitle.bitmap_unsupported` (`400`) and expose `extractable: false`, allowing clients to hide tracks that cannot be extracted as text.

### Playback, streaming & profiles

- **Per-profile bitrate cap** — `maxStreamingBitrateKbps` limits requested stream bitrate (`0` = unlimited, default). The lowest of the profile, client and server per-stream limits applies.
- **Per-profile HDR mode** — `hdrMode` supports `auto` (default, preserving HDR passthrough where supported) and `toneMapToSdr` (always convert HDR sources to SDR). Stored with existing profile preferences; no migration is required.
- **Transcoded audio settings** — `ffmpeg.audioBitrateKbps` (64–512, default `192`) controls transcoded AAC bitrate, while `ffmpeg.downmixToStereo` (default `false`) enables stereo downmixing. Defaults preserve previous output.
- **Playback view limits** — playback responses expose `effectivePreferences`, including the effective bitrate cap and HDR mode.
- **Subtitle language fallback** — profiles can configure `subtitleFallbackLanguages` (for example, `en,de`) to try languages in order when the preferred subtitle is unavailable. A fallback matching the audio language is skipped; the admin default is configurable through `profiles.defaultPreferences.subtitleFallbackLanguages`.
- **Resume rewind** — the `resumeRewindSeconds` profile preference (0–30 seconds, default `0`) controls how far playback rewinds when resuming. An admin default is available under `profiles.defaultPreferences.resumeRewindSeconds`.
- **Hide rating overlays per profile** — `hideRatingOverlay` is a new profile preference, disabled by default and stored with existing preferences.
- **Remove titles from Continue Watching** — `DELETE /v1/me/continue-watching/:metadataId` hides a title without clearing its resume position. It returns when played again. The dismissal is stored in `playback_progress.dismissed_at` (new migration).
- **Profile watch-state management** — `DELETE /v1/me/media-files/:mediaFileId/playback-progress?scope=file|title` clears progress for one file or the whole title. The default `title` scope clears every version of a movie or every episode of a series. `POST /v1/me/watch-state/bulk` marks up to 500 media files watched or unwatched.
- **Playback session improvements** — at the session limit, starting another version of a title already being streamed by the same profile reclaims its existing slot. Heartbeats preserve position and pause state, playback responses expose `heartbeatIntervalMs` (10 seconds), and `GET /playback-sessions/mine` returns `positionSeconds` and `paused`. `DELETE /playback-sessions/mine` closes all sessions belonging to the calling profile.
- **Stream capacity and termination** — `GET /v1/admin/live-activity` exposes `capacity.limit` and `capacity.active`. `POST /admin/live-activity/terminate` can stop up to 100 sessions in one request, reporting each result and auditing the supplied reason.
- **Recently ended playback sessions** — `GET /admin/live-activity/history` lists up to 200 recently ended sessions with title, profile, reason, start/end times and duration. History is in memory and resets on restart.
- **Playback session logs** — `GET /v1/admin/live-activity/:sessionId/log` downloads an active session's FFmpeg logs as a ZIP, including `timeline.json`. The archive is capped at 64 MB and records truncation in the timeline.

### Downloads, watchlist & notifications

- **Queued downloads** — requests exceeding `downloads.maxConcurrentPerProfile` wait for a running slot instead of being rejected. Each profile can have up to 200 waiting downloads; excess requests return `downloads.queue_full`.
- **Season downloads** — `POST /downloads/seasons` queues each episode using its default file and reports per-episode outcomes. A season estimated to exceed available quota is refused with `downloads.season_exceeds_quota` unless `force` is set.
- **Download retry, cancellation and quota** — `POST /downloads/:id/retry` retries failed or cancelled downloads, replacing the old row; `POST /downloads/:id/cancel` stops pending or running downloads and removes partial files. `GET /downloads` reports quota usage through `usedBytes` and, when limited, `maxBytes`.
- **Duplicate download protection** — requesting a title already queued or downloading for the profile returns `downloads.in_progress` (`409`) instead of creating a duplicate. Season downloads report these conflicts per episode and continue queueing the remaining episodes.
- **Download title links** — download lists, status/retry responses and admin download lists expose `metadataId` for the downloaded title, or `null` if unavailable. The list uses a batched lookup. Requires SDK 1.3.0.
- **Automatic watchlist cleanup** — `watchlistAutoRemoveWatched` (off by default, with an admin default under `profiles.defaultPreferences`) removes titles when their watched state completes: a movie finishes or every episode of a series is watched. Requires SDK 1.3.0.
- **Bulk watchlist operations** — `POST /me/watchlist/bulk` adds and removes up to 500 titles per list, returning `added` and `removed` counts. Missing titles reject the request; overlapping add/remove IDs return `watchlist.bulk_conflict`. `DELETE /me/watchlist` clears the profile's watchlist.
- **Notification pagination and deletion** — `GET /notifications/page` returns paginated notifications with `unreadOnly` and `type` filters. `DELETE /notifications/:id` removes one notification; `POST /notifications/delete` removes up to 200. Only the caller's notifications are affected.
- **Mark notifications read by type** — `PATCH /v1/notifications` with `{ "all": true, "type": "…" }` marks only one notification type as read or unread. Without `type`, behavior remains global.
- **Mute notification types per profile** — `mutedNotificationTypes` excludes selected types from notification lists, pagination and unread counts, and suppresses their live alerts. No migration is required.

### Administration, audit & observability

- **Rate-limit headers and route overrides** — rate-limited routes return `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Reset` on successful responses as well as refusals. `network.rateLimit.routeOverrides` allows bounded overrides for designated read-only admin and library routes, capped at 10 times each route's built-in budget. Sensitive authentication, session, API-key, setup, restore, install and plugin-install budgets remain fixed.
- **Filtered and paginated admin lists** — marker lists support `type`, `source` and `q`; worker jobs support `status`, `workerId`, `page` and `limit`; admin download jobs support `status` and pagination with per-status counts. The admin user list supports `role` and `status` filters.
- **Admin log search and export** — `GET /admin/logs` supports exact case-insensitive `module`, text `exclude`, and ISO 8601 `from`/`to` filters. Time filters apply to structured entries only. Responses expose `truncated` and `windowBytes` when the served log window is limited to 2 MiB. `GET /admin/logs/bundle` downloads all logs, including rotated and FFmpeg logs, as a ZIP.
- **Log cleanup preview** — `DELETE /admin/logs/cleanup?dryRun=true` counts files that would be removed without deleting anything or recording an audit entry.
- **Resource monitoring history and export** — `GET /admin/resources` accepts `hours` from 1 to 168 (default 24); `GET /admin/resources/export?format=csv|json` exports every sample in the selected window without thinning.
- **Audit search, summaries and export** — `GET /admin/audit` supports `q`; `GET /admin/audit/options` returns available resource types and administrators; `GET /admin/audit/summary` aggregates each administrator's activity. `GET /admin/audit/export?format=csv|jsonl` exports matching entries up to 10,000 and refuses larger exports with `admin.audit.export_too_large`.
- **Setting change tracking** — custom settings record `updatedAt` and `lastModifiedBy`. Saving or resetting settings emits `settings:changed` with changed keys to admin sessions.
- **Settings export/import** — `GET /admin/settings/export` exports dynamic settings in a versioned JSON document; `POST /admin/settings/import` validates and audits the entire import, rejecting unknown keys or invalid values without partially applying it. Unlisted settings remain unchanged.
- **Runtime log level** — `system.logs.level` changes log verbosity without restarting the server; debug log-file creation still requires debug/trace to be enabled at startup.
- **Health probes** — `GET /v1/health/live` reports whether the process is running, while `GET /v1/health/ready` returns `200` only when the database responds (`503` otherwise). Both are public and lightweight; `GET /v1/health` retains the full subsystem report.
- **Public server capabilities** — `GET /capabilities` reports whether trickplay and downloads are enabled, allowing clients to hide unavailable features without a session.
- **Migration status and database integrity** — `GET /v1/admin/database/migrations` lists shipped and applied migrations. `GET /admin/database/integrity` runs SQLite's quick check, and `POST /admin/database/optimize` refreshes planner statistics.
- **Database backup management** — `GET /admin/database/backups/:fileName/download` downloads an existing backup while rejecting path traversal. Manual backup creation and deletion are audited.
- **Database backup upload** — `POST /admin/database/backups/upload` accepts SQLite backups up to 512 MB, validating that they open, pass `quick_check` and contain a ReelVault migration journal. Uploads are disabled by default and require `system.database.backupUploadEnabled`; invalid files return `database.backup_invalid`.
- **Safer database restore** — restore first backs up the current database and returns the backup as `preRestoreBackup`. It is blocked during active streams unless `force: true`; the selected backup is copied before the database swap.
- **Worker history and controls** — `POST /admin/workers/purge-history` supports `dryRun` to preview the number of operations and jobs that would be removed. `PUT /v1/admin/workers/:workerId/enabled` pauses or resumes scheduled runs without clearing the queue; manual runs remain available.
- **Worker job recovery and watchdog** — `POST /v1/admin/workers/jobs/:jobId/retry` retries failed jobs as new standalone tasks. `GET /v1/admin/workers/watchdog` reports polling state and orphaned jobs requeued since startup.
- **Trickplay regeneration by scope** — `POST /v1/admin/trickplay/regenerate` supports one library, title or season, with optional `force`. Requests queue at most 2,000 files and return `matching`, `enqueued` and `remaining`. `POST /admin/trickplay/regenerate` also supports up to 50 titles in one operation.
- **Trickplay regeneration reporting and cleanup** — `GET /v1/admin/trickplay/operations/:operationId/report` distinguishes generated, budget-skipped, otherwise skipped, failed, cancelled and unfinished files. `DELETE /admin/trickplay/media/:mediaFileId` removes one file's previews; `POST /admin/trickplay/media/delete` removes up to 500. Dry-run mode counts affected previews without deleting or auditing. `GET /admin/trickplay/artifacts/stats` groups stored artifact rows by owner and kind.
- **Update history and environment reporting** — `GET /v1/admin/update/history` lists server and web UI installs and rollbacks. `GET /v1/admin/update/status` reports the container engine, root status and systemd unit type. Docker and Podman installs are detected as containers and refused in-place updates.
- **Update cancellation and stream protection** — `POST /admin/update/cancel` cancels an update while downloading, verifying or extracting. Once files are being replaced, cancellation is refused with `update.not_cancellable`. Server installs and rollbacks are blocked with `update.blocked_active_streams` (`409`) while playback is active, unless `force: true`; web UI updates are unaffected.
- **Update disk-space and database checks** — updates are refused before download when free space on the installation disk is below approximately five times the archive size. Before replacing files, the database is backed up and checked; an invalid copy stops the update with `update.database_integrity_failed`.
- **Offline account recovery** — `bun run admin:reset-password <email> [--password <value>] [--disable-2fa]` resets a password when nobody can sign in. Without `--password`, a random password is generated and printed once. All user sessions are revoked.
- **Offline two-factor enforcement control** — `bun run admin:two-factor-enforcement <on|off>` changes `auth.enforceTwoFactor` directly in the database. Restart the running server after using it.
- **Two-factor backup-code count** — `GET /v1/auth/two-factor/backup-codes` reports `remaining` without exposing the codes. Enforcement cannot be enabled through settings or the offline CLI until an administrator has enrolled in two-factor authentication.
- **Admin user sessions** — `GET /admin/users/:userId/sessions` lists unexpired sessions without exposing tokens. Admins can revoke one session or revoke all sessions for up to 100 users. User rows include `lastActiveAt` and `activeSessionCount`.
- **API-key rotation and editing** — `POST /admin/api-keys/:id/rotate` replaces a key's secret atomically and returns it once, preserving its other properties. `PATCH /admin/api-keys/:id` edits the name or expiry, and list responses include `createdByName`.
- **Bulk stream termination** — `POST /admin/live-activity/terminate` stops up to 100 playback sessions, reports each outcome independently and audits the supplied reason.

### Authentication, API & configuration

- **Change password** — `POST /v1/auth/change-password` lets signed-in users change their password. Invalid current passwords return `auth.invalid_current_password`; weak passwords return `auth.weak_password`. Other sessions are revoked while the current session remains signed in.
- **Profile PIN attempt limits** — incorrect PIN responses include `attemptsRemaining`. Ten wrong PINs within 15 minutes trigger `profile.pin_locked` (`429`) with `retryAfterSeconds`; missing PINs do not count. The limit matches the existing switch-route budget.
- **Remove a profile PIN or avatar** — profile updates with `pin: null` remove the PIN and `avatarUrl: null` remove the avatar. Omitted fields remain unchanged.
- **Profile PIN status** — `GET /profiles/:id/pin` returns `{ hasPin }` to the profile's owner without exposing the PIN.
- **Copy profile preferences** — `POST /profiles/:id/preferences/copy` copies overrides from another profile belonging to the same account. `POST /profiles` also accepts `copyPreferencesFromProfileId`.
- **Hidden menu pages per profile** — `hiddenPages` stores comma-separated page IDs (`collections`, `discovery`, `insights`, `devices`, `remote`) and defaults to empty.
- **Unified list envelopes and search parameters (breaking)** — list responses consistently use `data` instead of `items`, `jobs` or `sessions` for Continue Watching, worker jobs, scan findings, downloads, playback sessions and live history. Admin list searches use `q` on users, logs and worker jobs. Clients using the old fields must be updated.
- **Stable validation error codes** — invalid cursors, unsupported cursor sorting, oversized/deep/too numerous fields and excessive filter values return specific `validation.*` codes with applicable limits in `params.max`.
- **Detailed error codes and parameters** — plugin manifest/interface validation, catalog and repository errors, streaming sessions and segments, task scheduling, image and sidecar processing, log files and media-tools checks return specific codes and parameters instead of generic categories.
- **Stable failure codes across subsystems** — download, media-scan, plugin-repository and update failures expose codes through `errorCode`, `probeErrorCode`, `decodeErrorCode`, `lastErrorCode`, `serverLastErrorCode` and `webLastErrorCode`. Clients should translate codes rather than raw exception messages.
- **Plugin archive validation** — `POST /admin/plugins/validate` checks an archive's manifest, entry point, interface manifest, minimum server version and whether installation would install, upgrade, downgrade or reinstall. It changes no installed state and creates no audit entry.
- **Plugin failure reporting** — plugin load failures expose `errorCode` alongside the raw error. Domain errors preserve their codes; invalid packages use `plugin.manifest_invalid`, and other load failures use `plugin.load_failed`.
- **Plugin registration limits** — plugins may register up to 64 HTTP routes, 32 jobs, 32 scheduled tasks and 128 metadata providers, subtitle providers or media analyzers. Exceeding a limit fails loading with `plugin.registration_limit.*`.
- **Built-in server settings** — new runtime settings include `stream.hlsMaxMuxingQueueSize` (512–8192), `downloads.maxConcurrentPerProfile` (1–5), `trickplay.maxFramesPerFile` (300–5000), `plugins.blobs.retentionDays` (1–365) and `plugins.notifications.maxPerDayPerPlugin` (0–1000, where `0` disables plugin notifications).
- **Additional scanning and worker timeouts** — `workers.definitions.libraryScan.timeoutMs` and `workers.definitions.downloadsProcess.timeoutMs` are configurable from one minute to one day (default two hours). `scanning.pathScanTimeoutMs` controls the per-path scan limit (10 seconds to one hour, default two minutes).
- **Additional stream settings** — `stream.seekDebounceMs` (0–2000 ms, default 300) controls seek debounce. `stream.hlsSegmentDurationSeconds` reports that a restart is required when changed.
- **Runtime monitoring configuration** — changing the resource monitoring interval or enabling/disabling monitoring re-arms the sampler immediately. Settings also report units and restart requirements where applicable.
- **Bounded watchlist status requests** — `GET /me/watchlist/statuses` rejects more than 500 titles per request with `watchlist.statuses_too_many` and caps query length. The library endpoint's `siblings` parameter is a boolean (`true`/`false`).
- **Subtitle and notification channel time limits** — external plugin notification channels are abandoned and logged after 15 seconds, allowing other channels to continue.
- **Database maintenance commands** — `bun run db:check` checks integrity, `bun run db:vacuum` vacuums the database, and `bun run db:backup [target.sqlite]` checks integrity before creating a consistent snapshot. Stop the server before running `db:vacuum`.
- **Startup diagnostics** — `bun run doctor` checks the Bun version, FFmpeg/ffprobe, data-directory writability, disk space, database integrity and migrations, and bundled web UI. It explains fixes and exits non-zero if a problem is found.
- **Log level and support bundle** — the runtime log-level setting can be changed without a restart, and `GET /admin/logs/bundle` provides a ZIP of server, rotated and FFmpeg logs.
- **Development configuration** — `bun dev` sets `NODE_ENV=development`, enabling pretty logs and development diagnostics without editing `.env`.
- **Plugin configuration export, import and reset** — admins can reset individual fields or all fields, export configuration without secrets and import configuration without overwriting secret fields. Uninstalling a plugin backs up its configuration; reinstalling the same plugin restores it.
- **Public plugin catalog diagnostics** — `GET /admin/plugins/catalog` reports repositories that could not be read, including error codes, separately from plugin results.

### Plugin administration & interface control

- **Plugin UI switches** — admins can hide a plugin's entire UI or individual pages, dialogs, tabs, slot entries, search providers or playback pre-roll without disabling the plugin. `GET/PUT/DELETE /v1/admin/plugins/:pluginId/ui` manages switches stored in `plugin_ui_overrides`; unknown keys are rejected, changes are audited and switches are removed on uninstall.
- **Stable plugin slot IDs** — `ui.json` slot entries can declare an ID unique within the slot. UI switches remain attached when other entries are reordered or removed. Duplicate IDs are rejected; entries without IDs keep action-derived keys.
- **Unreadable plugin configuration visibility** — admin plugin endpoints and dashboard responses expose `configReadError` (`plugin.config_unreadable`) when an existing `config.json` cannot be read.
- **Secret presence in plugin configuration** — `GET /admin/plugins/:pluginId/config` returns `hasValue` for secret fields without exposing their stored values.
- **Plugin package details** — admin endpoints expose plugin `capabilities`, `installedAt`, installer-managed `source`, `integrityOk` and `updateAvailable`.
- **Plugin upgrade rollback** — the previous package is retained until the new version loads. If loading fails during installation or enablement, the previous package is restored with configuration saved since the upgrade; the plugin returns to `state: rolled_back`.
- **Honest plugin install results** — catalog and upload installs report `previousVersion`, `direction`, `state` and failure details (`error` and `errorCode`) when the new version does not load.
- **Plugin interface switch cleanup** — after an upgrade, switches for contributions no longer declared by the plugin are removed. Plugins without an interface manifest keep their switches.
- **Plugin CSP control** — `PUT /admin/plugins/:id/csp` with `{ "enabled": false }` prevents an installed plugin's manifest from adding sources to the page's content security policy. The setting persists across restarts and upgrades and applies immediately.
- **Bulk plugin enable/disable** — `POST /admin/plugins/bulk` processes up to 100 plugins independently and reports each result.
- **Pin plugin versions** — `PUT /admin/plugins/:id/pin` with `{ "pinned": true }` prevents catalog updates from being offered for the installed version. Explicitly installing a newer version remains possible.
- **Plugin configuration validation** — required fields cannot be saved blank; unreadable configurations and failed reloads are logged. Broken plugin packages are listed as failed under their directory name instead of disappearing from the admin list.

## Fixes

### Library scanning & metadata

- **Filename year parsing** — years inside titles no longer override the actual release year; for example, `Blade Runner 2049 (2017).mkv` resolves to _Blade Runner 2049_ (2017). Year-first formats such as `(1993) Jurassic Park` and `1993 - Jurassic Park` are also recognized correctly.
- **Provider ID tags and edition matching** — `[tmdbid-…]`, `{imdb-…}` and `[tvdbid-…]` tags are removed from parsed titles, and `Uncut` is ignored when matching edition names.
- **Rematch preserves locked metadata** — re-identifying a title no longer overwrites administrator-locked fields, including artwork, cast and genres, unless `overwriteLocked` is set.
- **Library metadata language respected** — title refresh, artwork refresh and provider reassignment now use the metadata language configured for the library.
- **Missing episode overviews** — when a season payload omits an episode overview, the importer requests that episode individually and uses its overview when available.
- **Scan results report removed files** — scan results now include the number of files actually removed. Removals skipped by the mass-removal guard or unreliable storage are excluded; `analyzedFiles` remains `0` because scanning performs a diff and analysis occurs in ingest jobs.
- **Scans take priority over bulk jobs** — library scans are enqueued with higher priority than bulk background work instead of waiting behind every pending ingest or refresh job.
- **Provider cache correctness and bounds** — metadata lookup cache keys now include the library's metadata language and provider order. Per-library provider overrides are capped at 200 entries, and changing `plugins.providers.detailsCacheTtlMs` rebuilds provider result caches without a restart.
- **Stale catalog IDs return 404** — watchlist additions, ratings and watched-state syncs involving deleted catalog entities now return `404 entity.not_found` with the relevant metadata or media-file ID.
- **Repeated watched actions are idempotent** — marking an already watched file again no longer creates duplicate history entries or inflates analytics. Manually marking an episode fully watched also completes its progress, allowing Continue Watching to advance to the next episode.
- **"Not interested" titles are excluded** — titles rated `0` no longer appear in Discover recommendations or Trending.

### Cache invalidation & data consistency

- **Catalog caches update after metadata changes** — artwork changes, title creation/deletion/merge, orphan purges, refreshes and scans now invalidate affected catalog caches, including people, companies, genres, keywords and collections.
- **Catalog entity edits invalidate lists** — creating, editing, deleting, reordering or refreshing genres, companies, keywords, people, episodes and collections now clears affected cached list responses.
- **Notification lists update immediately** — creating notifications clears the recipient's cached list alongside the unread badge, including batched new-episode notifications.
- **Discover and insights reflect completed playback** — finishing a movie or episode invalidates the profile's cached Discover view and insights.
- **Avatar changes invalidate cache after commit** — profile cache invalidation now occurs after the avatar transaction commits, preventing the previous avatar from being served for several seconds.
- **Profile default changes invalidate effective preferences** — saving or resetting `profiles.defaultPreferences.*` flushes cached responses that include effective preferences.
- **Settings audit records actual values** — the audit trail now stores saved settings correctly instead of recording an empty `{}` as the "after" state.

### Authentication, API & error handling

- **Admin leaderboard dates** — last-played timestamps are now interpreted as epoch seconds rather than milliseconds, eliminating dates in 1970.
- **Dashboard works without a log file** — missing log files are treated as empty logs instead of causing `500` responses on the dashboard or log list.
- **Blocked accounts lose API-key access** — API keys are rejected while their owner is blocked; timed blocks end when their expiry passes.
- **Anonymous session revocation** — `DELETE /v1/auth/sessions` returns `401` rather than `500` when no session is present.
- **Log deletion errors** — deleting a missing log file returns `404`. Attempts to target the logs directory itself or include a NUL byte are rejected as invalid input.
- **Unsafe plugin archive paths** — plugin archives containing NUL bytes in member names are rejected as unsafe paths instead of producing raw filesystem errors.
- **Fresh installation startup** — the wildcard-host constant is initialized before the boot check, preventing reference errors before setup has completed.
- **Server-side response validation** — responses that violate their own schema now return a logged `500 internal`, not `400 validation.invalid_request`. Invalid request input continues to return `400`.
- **Stable authentication error codes** — registration, login, setup and admin user-action failures now use stable codes such as `auth.email_registered`, `auth.weak_password`, `auth.invalid_email`, `auth.user_banned`, `auth.invalid_credentials` and `auth.request_rejected` instead of leaking raw Better Auth messages.
- **Download error codes and status codes** — disabled downloads return `403 downloads.disabled`; duplicate and quota-exceeded requests return `409 downloads.in_progress` and `409 downloads.quota_exceeded` with quota parameters. Additional errors include `downloads.media_file_required` and `downloads.duration_unknown`. Internal insert failures now return `500 internal`.
- **Consistent stream limits and throttling** — server-wide and per-user stream limits return `429 stream.limit_reached` with scope, limit and retry information. Rapid session starts return `429 stream.creation_throttled`, and applicable `429` responses include `Retry-After`, exposed through CORS. Missing active profiles consistently return `401 auth.profile_required`.
- **Stream errors carry actionable codes** — missing segments, rebuilding playlists and sessions not ready return `stream.segment_not_found`, `stream.segment_not_ready`, `stream.playlist_rebuilding` and `stream.not_ready`. Stream-limit errors include the active-session count.
- **API reference corrections** — OpenAPI documentation now includes missing admin-only `403` responses, response schemas and descriptions for admin downloads, two-factor authentication and playback heartbeat, corrected worker trigger documentation, and complete admin-module and event-stream tags.
- **List-query validation** — invalid cursors, unsupported cursor sorting and field/filter limits return specific `validation.*` codes with applicable maximum values.

### Plugin lifecycle & configuration

- **Disabled plugins no longer serve UI assets** — the plugin UI asset endpoint returns `404 plugin.not_found` unless the plugin is enabled.
- **Upgrades preserve disabled state** — upgrading or reinstalling a disabled plugin no longer re-enables it.
- **Plugin rate limits are isolated** — each plugin now has its own per-profile rate-limit bucket instead of sharing one across all plugin routes.
- **Notification channel failures are visible** — administrators receive a notification when an external channel starts failing, with repeated failures suppressed until delivery succeeds again.
- **Required plugin fields cannot be saved blank** — configuration updates reject empty required fields with `plugin.config_invalid` and identify the field. Existing stored values count as set.
- **Plugin configuration errors are no longer silent** — unreadable configuration files and failed reloads after saving are logged; broken plugin packages appear as failed entries until fixed.
- **Plugin settings report validation errors** — invalid setting values include allowed `min`/`max` bounds through `admin.settings.invalid_value`; unknown keys return `admin.settings.unknown_key` instead of being silently dropped.
- **Plugin and repository errors are more specific** — archive checks and plugin repository operations report stable codes and parameters for the exact failing check rather than generic error categories.

### Streaming & FFmpeg

- **HLS segment duration is stable during playback** — running sessions no longer read a changed segment-duration setting while their FFmpeg process uses the old grid. Changes apply after a server restart.
- **Playback diagnostics use the active encoder** — each session captures its encoder environment at creation, so later changes to hardware acceleration or tone-mapping settings do not misreport the running stream.
- **HDR transcode reasons are accurate** — diagnostics no longer claim that HDR was tone-mapped when no tone-mapping filter was available; the response reports `toneMapped: false`.
- **Start-up FFmpeg and environment errors are clearer** — invalid environment values produce one line per variable with a fix hint, occupied ports identify `APP_PORT`, and `.env.example` uses the default port `3030` for `APP_PUBLIC_URL`.
- **Configuration warnings at startup** — malformed allowed-origin entries and FFmpeg versions older than the recommended 6.x release are reported as warnings.
- **Development mode uses development settings** — `bun dev` now sets `NODE_ENV=development`, enabling pretty logs and dev-only diagnostics. The development default bind is `0.0.0.0`; pending setup without a setup token produces a network-access warning.
- **Unwritable data directories fail clearly** — an invalid or unwritable `ROOT_DIR` reports the path, cause and remediation, then exits instead of throwing a low-level filesystem error.
- **Password sign-in attempts reset after success** — failed password attempts no longer remain counted against the per-account limit after a successful login.
- **Deleting the active profile clears its cookies** — `current_profile_id` and PIN-unlock cookies are cleared when the profile currently in use is deleted.
- **Profile bootstrap without an active profile** — `GET /me` now requires only a session and returns `profile: null`, allowing the profile picker to load. Other `/me` routes still require an active profile.
- **Settings accept empty values when the default is empty** — `ffmpeg.hwaccelDevice`, `plugins.http.allowedDomains` and empty profile-language defaults now accept `""`; settings with non-empty defaults still reject empty input.
- **Default-valued settings no longer create overrides** — saving a value equal to its definition default removes the stored override, preserving environment fallbacks such as `APP_FFMPEG_PATH`.
- **Watcher settings re-arm timers immediately** — changes to `scanning.watcherFallbackIntervalMinutes` or `scanning.scheduledScanIntervalHours` take effect without waiting for a restart.
- **Image upload size follows its setting** — artwork uploads are no longer hard-capped at 20 MB when `images.maxUploadBytes` is higher. The configured limit is enforced with `images.upload_too_large`.
- **Orphaned subtitle renditions are cleaned up** — a daily cleanup removes extracted `.vtt` files without subtitle records, using a 10-minute grace period for in-flight extractions.
- **Orphaned download files are removed** — the daily download sweep removes artifact directories whose download rows no longer exist, while leaving directories not named after a download ID untouched.
- **API-key throttle no longer delays shutdown** — the last-used throttle timer is unreferenced so it cannot keep the process alive.

### Database, updates & operations

- **Failed database backups report a specific code** — unsuccessful backups return `database.backup_failed` with the backup process exit status; detailed diagnostics remain in server logs.
- **Update failures and rollback are recorded** — failed installs and rollbacks, exhausted worker retries, and disk/memory pressure now create persisted administrator notifications, deduplicated per failure over six hours.
- **Collection membership survives title merges** — merging title versions transfers source collection memberships to the target without duplicating an existing target entry.
- **Admin user creation returns the correct status** — creating a user now returns `201 Created`, and list pages below page 1 are clamped to the first page.
- **Clearer setting feedback** — settings validation reports range limits and unknown keys instead of silently dropping invalid changes.
- **Worker and scan timing is configurable** — library-scan, download-processing and per-path scan timeouts can be adjusted through their respective settings, with changes applying to newly started work.
- **Database maintenance is safer** — backup creation checks database integrity before writing a snapshot, and restore creates a recoverable copy before replacing the database.

### Analytics & reporting

- **Interrupted playback counts in admin analytics** — sessions ending before a title finishes count toward plays, watch time, leaderboards, top titles and recent plays after `system.analytics.minPlaySeconds` (default 60 seconds, range 0–3600). `completedPlaysCount` distinguishes finished plays from `totalPlaysCount`. Watch history and insights remain unchanged; interrupted sessions follow watched-history retention settings.
- **Failed operations are visible to administrators** — important worker, update and resource-pressure failures persist as notifications instead of being broadcast only to connected dashboards.
- **Log truncation is reported** — admin log responses identify when only the last 2 MiB are served, enabling the viewer to communicate that search and pagination cover a limited window.
- **Watch-state and recommendations remain consistent** — repeated watched actions no longer inflate history, completed episodes advance Continue Watching, and titles marked "not interested" are excluded from recommendations and Trending.

### Compatibility notes

- **List response fields changed** — clients must migrate from `items`, `jobs` and `sessions` to `data` for the affected endpoints. Admin search parameters on users, logs and worker jobs now use `q`.
- **Existing profile databases** — new profile preferences such as `hdrMode`, `hideRatingOverlay`, `resumeRewindSeconds`, `watchlistAutoRemoveWatched`, `mutedNotificationTypes` and `hiddenPages` use the existing preference storage unless a specific migration is noted above.

# v1.3.1

### Fixes

- **Log file memory grew under request load** — the file stream wrote one chunk per log line, so queued lines piled up in memory faster than they drained. Each queued batch is now one write.
- **Seasons and episodes stay in season order** — the per-show season and episode reads had no `ORDER BY`. Before planner statistics exist, SQLite walks an index that happens to give season order; after `ANALYZE` it can return insertion order, so Season 3 could list before Season 1. Both reads now sort by season number, and episodes by episode number within it.
- **Collections need the full `minItems` count** — the threshold check matched any collection with at least one title, so with the default of two, single-title collections were counted and listed. A collection now needs `minItems` titles, in both the count and the page.
- **Movie smart-play resumes the file watched last** — with several files, smart-play read the first progress row, which had no defined order, so it could start a fresh play on a finished file instead of resuming the half-watched one. Progress rows are now read newest first.
- **Quick-connect pending entries are capped at 1,000** — the 15-minute TTL alone let a burst of pairing requests grow the pending maps. The oldest entry is evicted at the cap.

### Performance

- **The response cache budgets bytes, not entries** — with the old 512-entry cap, cache-on browsing was no faster than cache-off (1,707 vs 1,711 req/s at c=50). Each body is charged by length against 2 MiB per GiB of RAM (32–256 MiB), with an 8,192-entry bound.
- **Cache hits write their headers once, and Accept-Encoding results are memoized** — a hit set Cache-Control, Vary and ETag twice. Negotiation results are kept in a bounded 64-entry LRU.
- **Elysia's response transform encoding is off** — SDK `t.Date()` fields made Elysia run its transform over every uncached response. `JSON.stringify` writes the same ISO timestamps, and the compiled response check still runs. One change: a number in a timestamp field is now served as a number instead of failing response validation with a 422.
- **Metadata relations are prepared, and detail loads in one statement** — the detail page ran ten relation queries; it now runs one prepared statement. `metadataRepository.findById` went from 11 to 2 statements, and list and detail order their arrays the same way.
- **The scan findings page counts inside the findings query** — `librariesService.getScanFindings` went from 3 to 2 statements.
- **Collections use the junction index** — listing collections joined and grouped the whole junction table. It now probes the index and counts with `COUNT(*)`.
- **Collection lists reuse poster previews** — each list page re-read the member count and up to four posters for every collection, and the poster query scanned every member title. Previews are cached per collection (1,024 entries, 10 s TTL) and dropped by the writes that flush list bodies; reads inside a transaction bypass the cache. A write that does not flush list bodies can leave previews stale for up to 10 s, the same bound as list totals.
- **Title search probes a trigram index before its fallback scan** — a term with no match scanned the whole catalog, because a leading-wildcard `LIKE` cannot use an index. An FTS5 trigram table answers an empty probe without scanning; matches still pass the `LIKE` check, so results are unchanged.
- **Media-file, playback and primary-key reads are prepared** — these reads rebuilt Drizzle query builders on every call. They now use prepared statements, with id lists passed through `json_each`. The media-files and collections rows include some of this work; playback reads have no separate measurement in this release.
- **Logs and static files do less per request** — log lines are written as one buffer per 2 ms window, and access lines skip pino's per-line sanitizer. Rate-limit overrides parse once per settings revision, and the web root and static files are stat'ed once.
- **Heavy packages load on first use** — libvips loads with the first image operation, and the XML sidecar, zip and plugin packages load when used. The `uuid` dependency is removed; provider person ids keep their values.

### Performance benchmarks

Seeded catalog of 5,000 rows on one machine, managed server. Each value is the median of three rounds run in alternating order (the code before this release, then this release); the machine was quiet (1-minute load below 2) before each run. Rows marked "cache off" use `--no-cache`. Within-side spread is within ±5% except collections at c=100 (base 1,556–1,810 req/s, this release 3,867–5,622 req/s).

| Area       | Benchmark                                                                                 |  Before |   After |      Change |
| ---------- | ----------------------------------------------------------------------------------------- | ------: | ------: | ----------: |
| HTTP       | `GET /v1/metadata?limit=24` catalog browse, cache on, c=50 — req/s                        |   1,707 |  30,078 | **+1,662%** |
| HTTP       | Same, cache on, c=50 — p95                                                                | 44.1 ms |  2.7 ms |  **−93.9%** |
| HTTP       | Same, cache off, c=50 — req/s                                                             |   1,711 |   2,422 |  **+41.6%** |
| HTTP       | Same, cache off, c=50 — p95                                                               | 43.5 ms | 30.9 ms |  **−28.9%** |
| HTTP       | `GET /v1/metadata?limit=24` catalog browse, cache off, c=50, `encodeSchema` alone — req/s |   1,974 |   2,457 |  **+24.4%** |
| HTTP       | Same, c=50, `encodeSchema` alone — p95                                                    | 37.3 ms | 30.0 ms |  **−19.4%** |
| HTTP       | `GET /v1/media-files?limit=24`, cache off, c=50 — req/s                                   |   1,888 |   3,778 | **+100.1%** |
| HTTP       | `GET /v1/collections?limit=24`, cache off, c=50 — req/s                                   |     951 |   1,916 | **+101.4%** |
| HTTP       | Same, c=100 — req/s                                                                       |   1,645 |   4,981 | **+202.8%** |
| HTTP       | `GET /v1/collections?limit=24`, cache off, c=1, poster-preview change alone — req/s       |     480 |   2,757 |   **+474%** |
| HTTP       | Same, c=1 — p95                                                                           | 2.80 ms | 0.60 ms |  **−78.6%** |
| HTTP       | `GET /v1/metadata/:id` movie detail, cache off, c=10 — req/s                              |  11,758 |  18,564 |  **+57.9%** |
| HTTP       | `GET /v1/metadata/search/global?q=zzzq` (no-match fallback), cache off, c=50 — req/s      |   1,125 |   5,167 | **+359.2%** |
| HTTP       | Same, c=50 — p95                                                                          | 49.0 ms | 11.1 ms |  **−77.3%** |
| Static     | `GET /` SPA entry, c=50 — req/s                                                           |  36,217 |  55,020 |  **+51.9%** |
| Static     | `/assets/app.js` (64 KiB), c=50 — req/s                                                   |  16,158 |  25,820 |  **+59.8%** |
| Static     | `/assets/app.js` range `bytes=0-4095`, c=50 — req/s                                       |  17,142 |  30,170 |  **+76.0%** |
| In-process | Cache hit through `app.handle`, browser `Accept-Encoding`, c=1 — req/s                    | 225,939 | 248,490 |  **+10.0%** |
| In-process | Same, c=50 — req/s                                                                        | 197,085 | 224,645 |  **+14.0%** |

The browse and collections rows are the combined result of every change above; they do not isolate one change. The `encodeSchema` rows isolate that one change: the same build with only the option flipped, three alternating rounds per side. The poster-preview rows isolate that change: the tree before it, then with it, three alternating rounds per side. They ran at a 1-minute load of 8–9 from other processes, so their absolute numbers sit below the rows above.

### Additional measurements

- Idle RSS 154.4 → 141.1 MB (−8.6%) and peak RSS 179.0 → 163.1 MB (−8.9%): median of nine boots per side, alternating in blocks of three. Boot time (spawn to health) 544 → 529 ms, with overlapping ranges, so no measurable change.
- Query-count audit: all 19 audited operations are within budget.
- Responses: `/openapi/json` is byte-identical to the previous release. Of 34 probed HTTP endpoints, 32 return the same status and body; the other two (`/v1/health` and `/v1/admin/dashboard`) report live memory figures, which also change between runs of this release.
- Season and episode order adds no measurable cost: the per-show episode read goes 13.1 → 13.3 µs for 50 episodes and the season read stays at 1.3 µs (in-process, after `ANALYZE`). The planner walks the season and episode index in order, so no temp sort is added.
- Playback progress read with the newest-first order: 1.30 → 1.63 µs per call (+0.33 µs, in-process). The planner adds a temp sort over the title's progress rows; kept because resume depends on it.
- Collection threshold probe `LIMIT 1 OFFSET minItems − 1`: 0.58 → 0.61 ms at the default `minItems` of 2 (+5%), and 0.58 → 0.64 ms at 3, for a 2,000-collection catalog with 12 titles each (in-process). The probe reads up to `minItems` junction rows per collection instead of one.
- Collection poster previews, in-process (`findPage` limit 24, 5 collections, 5,000 titles): a cached read with a distinct poster per title goes 9,558–9,659 → 85–106 µs; with the shared-poster seed, 1,522–1,719 → 74–88 µs. A read after a flush keeps the uncached path: with distinct posters, the median across six alternating rounds is 9,522 → 9,675 µs (+1.6%, within host noise).

# v1.3.2

## Features

### Playback

- **Software-transcode capacity cap** — software video transcodes are capped from measured CPU capacity (2–4) to keep cores free for the interface. Hardware transcodes and remuxes are unaffected; `stream.maxSoftwareTranscodes` overrides the cap (`0` = automatic).

## Fixes

### Playback & streaming

- **Fixed distorted software transcodes** — downscaling now produces the correct resolution, including software fallbacks.
- **Fixed direct-stream seeking** — seeks now use the correct keyframe position.
- **Fixed playback session cleanup** — released sessions no longer keep capacity reservations or close newer operations.
- **Fixed playback during shutdown** — active sessions close gracefully on `SIGINT`/`SIGTERM`; cancelled seeks return a specific error.
- **Fixed buffer checks after a restart** — seeking no longer reports data as buffered while the restart clears it.
- **Fixed stuck FFmpeg processes** — cancelled downloads now stop even when FFmpeg ignores the normal stop signal; FFmpeg and FFprobe waits are bounded.
- **Fixed HLS keyframe intervals** — GOP sizing now follows the source frame rate.
- **Fixed encoder diagnostics** — logs now name the accelerator and encoder actually used, including after a software fallback.
- **Fixed startup with a hung hardware probe** — the hardware test now has a short fixed budget and cannot delay server startup.
- **Fixed keyframe caching** — cached probes no longer return a keyframe from after the requested position.
- **Fixed playback decisions** — the source bitrate and container are now read, so limits, remuxing and seek probes use the right values.
- **Fixed sidecar subtitles** — `.srt`/`.ass` files next to a video now play instead of returning 404.
- **Fixed stuck offline downloads** — a failed download releases its running slot, so retries and other downloads continue without a restart.
- **Fixed download cancellation** — cancelling can no longer overwrite the final status or delete a completed file.

### Libraries, scanning & metadata

- **Fixed episode numbering** — four-digit episode numbers and formats such as `S01E100`, `1x100` and `E1000` are recognised without mistaking release years for episodes.
- **Unified episode filename recognition** — regular scans, sidecar scans and offline rebuilds now read the same naming formats.
- **Fixed duplicate episode imports** — a second file for an existing episode no longer interrupts an offline rebuild.
- **Fixed false new-episode notifications** — adding another file for an existing episode no longer sends one.
- **Fixed duplicate title matching** — titles differing only in capitalization or Unicode are matched consistently; conflicting provider updates merge duplicates instead of failing.
- **Fixed Windows library cleanup** — removed files no longer leave stale media entries or scan findings.
- **Fixed lost scan findings after a failed import** — a file whose import fails stays in the library's scan findings instead of dropping out of the list.
- **Fixed subtitle extraction** — MKV cover art, fonts and data tracks are no longer imported as subtitles; editing a subtitle clears cached cues.
- **Fixed deleted subtitle caching** — deleting a subtitle now clears its cached file information immediately.
- **Fixed duplicate external subtitles** — uploading the same language again no longer reports it as missing or deletes the file.
- **Fixed WebVTT uploads** — files with a UTF-8 BOM are accepted.
- **Fixed bulk watched status** — files without a known duration can be marked watched.
- **Fixed watch-history writes** — progress and history are saved together, so completed plays no longer disappear after a failed write.
- **Fixed library deletion safety** — deleting a file or title now respects active playback sessions, like bulk deletion.
- **Fixed provider override updates** — failed updates no longer erase existing library overrides.
- **Fixed title matching for special letters** — ł, ø, đ, ß, æ and œ now match their ASCII provider spellings.
- **Fixed show titles with a resolution tag** — `Show 1080p S01E02.mkv` no longer takes `1080p` into the show title.
- **Fixed backdrop choice** — the lowest-numbered local backdrop is used consistently.
- **Fixed refresh language** — title, artwork and single-episode refreshes now keep the library's metadata language.
- **Fixed moved files** — moving a file to another title now updates cached pages, library stats and sidecar NFOs immediately.
- **Fixed global search wildcards** — `%` and `_` are treated literally in genre and collection names.

### Plugins & integrations

- **Fixed plugin installation and removal** — stale lockfile entries and manually created directories no longer block reinstall or uninstall.
- **Fixed plugin upgrades and rollback** — failed upgrades leave no duplicate entries, and a disabled plugin stays disabled.
- **Fixed plugin state persistence** — concurrent installs can no longer overwrite pinned or CSP settings.
- **Fixed corrupt plugin storage** — invalid JSON returns `plugin.storage_corrupt` and logs the plugin and key.
- **Fixed plugin lifecycle isolation** — unloading a plugin no longer unregisters core workers with the same name.
- **Improved plugin configuration errors** — lockfile read and write failures are no longer silent when enabling or disabling a plugin.
- **Improved plugin repository diagnostics** — counts are accurate and unsupported token formats report the real error.
- **Improved plugin event timing** — plugin handlers for enabling, disabling, finished library scans and ready media files run in the background, so the action that triggered them no longer waits for them.
- **Improved plugin administration performance** — manifests and lockfiles are no longer reread for every admin view.
- **Fixed notification channel errors** — failures are logged without unhandled promise rejections.
- **Fixed notification creation errors** — a notification is no longer reported as failed when its live update fails after it was saved.
- **Fixed phantom plugin cards** — reloading an uninstalled plugin now returns `404 plugin.not_found` instead of leaving a failed card.
- **Fixed duplicate plugin entities** — registering the same entity id twice in one batch is rejected with `plugin.entity_duplicate`.
- **Fixed uninstalled plugin configuration** — the endpoint returns `404 plugin.not_found` instead of reporting a broken package.
- **Fixed plugin artifact content types** — plugin artifacts now pass the same content-type allow-list on creation, so a hook cannot store `text/html`.
- **Fixed rejected plugin hooks** — a rejected hook now returns `403 plugin.hook_rejected` with the hook and plugin name.

### Workers & background operations

- **Fixed operation progress** — resumed operations count only jobs actually re-enqueued, and fully queued operations no longer stay pending.
- **Fixed cancellation of dependent jobs** — shared dependencies are counted once, so progress cannot exceed 100%.
- **Fixed job cancellation races** — pending jobs are cancelled before running jobs, and cancelled operations cannot start more work.
- **Fixed partial job cancellation** — cancelling a queued job and its pending dependents now succeeds or fails as one step.
- **Fixed worker finalization** — failed finalization is logged instead of producing an unhandled rejection.
- **Fixed manual worker runs** — deduplication races no longer leave phantom pending operations.
- **Fixed worker progress consistency** — task and operation progress now update in one transaction.
- **Fixed damaged worker results** — an unreadable result is treated as missing instead of failing the audit endpoint.
- **Fixed worker resource tracking** — finished workers are removed from the active-count map.
- **Improved scheduled jobs** — due jobs are enqueued concurrently instead of one by one.
- **Fixed library watcher recovery** — rescue mode reacts immediately when enabled or disabled.

### Administration, security & reliability

- **Secured state-changing requests** — media audit, quick-connect, two-factor and setup requests now enforce the right cross-site and origin checks.
- **Fixed log deletion and downloads** — blank log IDs are rejected, so a request cannot target the active log by accident.
- **Fixed database restoration** — the server shuts down gracefully, restores the backup and starts again.
- **Fixed startup diagnostics** — startup failures and port conflicts are written before the process exits.
- **Improved shutdown reliability** — every shutdown step runs even if another fails, and repeated signals force an exit.
- **Fixed session cookies** — malformed authentication cookies are treated as missing sessions instead of causing 500s.
- **Fixed rate-limit reporting** — successful responses now report the correct limits for custom budgets.
- **Fixed request paths** — normalized `.` and `..` segments can no longer bypass rate-limit exemptions or public-request checks.
- **Improved request validation** — shared schemas now validate route parameters and library field selections consistently.
- **Improved error diagnostics** — database, FFmpeg, worker, cache, concurrency, sorting and settings errors now carry specific codes while still returning 500.
- **Fixed error type names** — logs now report the actual failing error type.
- **Fixed timer crashes** — realtime and streaming timer errors are logged instead of taking the server down.
- **Bounded sidecar subtitle checks** — large folders no longer open thousands of file handles at once.
- **Fixed paginated ordering** — recommendations, markers, admin users and sessions no longer skip or repeat rows when timestamps match.
- **Fixed container CPU monitoring** — container CPU now uses cgroup measurements instead of host-wide usage.
- **Fixed negative memory readings** — usage is clamped to the effective total, so the dashboard no longer fails under a memory limit.
- **Fixed partial preference updates** — a failed save no longer leaves a profile's preferences half-updated.
- **Fixed admin profile routes** — profile listing and creation now return 404 for unknown accounts.
- **Fixed server component upgrades** — failed swaps restore moved files instead of leaving the installation without the server directory.
- **Fixed static asset MIME types** — web and plugin assets now use consistent types, including JavaScript, fonts and WebVTT.
- **Improved server rescue** — download-retention timers stop before database closure, and startup/shutdown failures are reported more reliably.
- **Fixed plugin CSP updates** — the web Content Security Policy is rebuilt when plugins change, not on every asset request.
- **Fixed plugin repository counts** — totals now return the actual number of entries.
- **Fixed lost error causes** — an error raised while handling another error now keeps the original as its cause, so logs show the real failure.
- **Fixed expired API keys** — expired keys are refused immediately instead of staying valid through the authentication cache.
- **Fixed database optimize** — the admin action now refreshes both database connections.
- **Fixed release years west of UTC** — 1 January releases no longer show the previous year on servers with a negative UTC offset.
- **Fixed trending ranks** — candidates now use the same popularity scale, so barely played titles cannot outrank popular ones.
- **Fixed graceful shutdown** — log flushing no longer turns a clean shutdown into a timeout and failure code.
- **Fixed administration commands in release installs** — `doctor`, `admin:reset-password`, `admin:two-factor-enforcement` and `db:*` now run through `./start.sh <command>` (`start.bat` on Windows).
- **Fixed release archives** — archives now bundle the tested Bun 1.4.4 and no longer include the server's 400 test files.
- **Secured cookie-authenticated changes** — state-changing requests that carry a session cookie from an untrusted origin are refused on every route, not only on sign-in and setup.
- **Plugin routes no longer receive credentials** — plugin HTTP routes no longer see the caller's session cookie, authorization header or API key.
- **Fixed profile limits** — profile names over 100 characters and avatars that are neither web addresses nor local images are refused.
- **Fixed wrong-type uploads** — a file that does not match the expected type, such as an SVG avatar, returns a validation error instead of a server error.
- **Fixed download file errors** — a missing or foreign download file returns the standard error response instead of plain text.
- **Fixed conflicting plugin package entries** — a package whose entries clash, such as a file where an earlier entry made a folder, is rejected with a validation error instead of a server error.
- **Fixed fractional page and limit values** — a `page` or `limit` such as `1.5` returns a validation error instead of a server error.

### Runtime

- **Bun 1.4.4** — the bundled runtime now includes security fixes for TLS, WebSocket, `Bun.password`, `Bun.serve`, `bun:sqlite` and the package manager.

## Performance

### Database & query efficiency

- **Faster catalog lists** — catalog pages no longer probe every title for media files. Cold 50,000-title catalog: page **10.61 → 1.36 ms**, recently added **30.6 → 0.73 ms**; HTTP c=10 browse **103 → 610 req/s**, Discover **25 → 52 req/s**.
- **Faster similar titles** — the ranked page scores each candidate once. 50,000 titles: cold rank **29.75 → 13.39 ms**; HTTP c=10 **34 → 98 req/s**.
- **Library and dashboard stats update instantly** — counts and sizes are no longer recalculated on every request. Cold 50,000-file HTTP c=10: library list **133 → 2,478 req/s**, detail **133 → 2,698 req/s**, admin dashboard **37 → 59 req/s**.
- **Faster collection posters** — previews read only the first 16 poster rows per collection and keep the exact result when needed. Cold page **20.6 → 1.9 ms**; HTTP c=10 **611 req/s**.
- **Faster similar and genre queries** — similar titles and genre-filtered lists read less data. Similar score **19.1 → 16.5 ms**; filtered `year+genre` count **6.6 → 5.3 ms**.
- **Faster Discover** — recommendations fetch fewer columns and load genres, keywords and cast together. Cold HTTP c=1 **26.4 → 21.9 ms**.
- **Faster watched-history listing** — the default page now reads a covering index instead of sorting the whole profile history. Time is unchanged at **0.44 ms**.
- **Faster catalog pagination** — typed title browsing **0.14 → 0.03 ms**; offset browsing **0.14 → 0.004 ms**; descending **0.13 → 0.02 ms**.
- **Fewer database reads** — playback **4–5 → 1–2 statements**, Continue Watching **5 → 2**, title details **2 → 1**, collections **6 → 4**, Discover **10 → 6**.
- **Faster bulk watched updates** — marking 40 files takes **121 → 4 statements**.
- **Faster marker imports** — 50 files take **300 → 5 statements**, or **30.4 → 3.3 ms**.
- **Faster relation loading** — 5,000 titles take **9 → 3 statements**; large ID batches take **30 → 9**.
- **Faster watchlist and rating writes** — throughput **+27%** for watchlist toggles and **+19%** for ratings.
- **Faster trickplay artifact lookup** — 200 files **15.2 → 0.5 ms**.
- **Faster statement caching** — a 48-query-shape benchmark **0.11 → 0.03 ms**.
- **Faster database maintenance** — 20,000 rows **30.6 → 9.6 ms**; longest event-loop stall **25.6 → 0.1 ms**.

### Library scanning

- **Lower scan memory** — a 100,000-file scan peaks at **148–150 MB** instead of **165–166 MB**, with scan time unchanged.

### HTTP, caching & resource usage

- **Faster bulk watch-state checks** — 500 files are checked with bounded concurrency instead of one by one.
- **Less per-request work** — paths and credentials are parsed once; static assets skip session/profile lookups; 4,000 authenticated asset requests **773 → 740 ms**.
- **Faster compression** — low-core hosts use faster compression; a 617 KB details payload **1.16 → 0.77 ms**.
- **Less response copying** — a 64 KB body copy **0.88 → 0.015 ms**.
- **Better response and image caches** — similar-title and admin requests are coalesced, insight caches invalidate per profile, and rewritten images stay newest. Provider caches now share a RAM-based budget.
- **Faster plugin reads** — a cache-miss manifest read **0.405 → 0.022 ms**.
- **Less worker and cleanup overhead** — due jobs run concurrently; bulk deletes collect active sessions once; maintenance yields between batches.
- **Faster first-run checks** — setup checks whether an account exists instead of counting users.

### Trickplay generation

- **Faster trickplay rendering** — independent sprite grids render concurrently within a CPU budget. A 10-minute 1080p source with 300 frames **17,390 → 6,524 ms** (2.67×).
- **Fixed trickplay slowing the whole machine** — at most two sprite grids render at once, and each seek decodes on one thread, so generating trickplay no longer saturates every core and several gigabytes of memory.

### Performance measurements

HTTP results use 10 concurrent clients unless noted. Figures come from this release's recorded benchmarks; results depend on the machine and workload.

| Area                                            |                Before |                   After | Change                               |
| ----------------------------------------------- | --------------------: | ----------------------: | ------------------------------------ |
| **Catalog browse, 50,000 titles (c=10)**        | 103 req/s, p95 103 ms |    610 req/s, p95 18 ms | 5.9× throughput; 82% lower p95       |
| **Projected catalog browse (c=10)**             | 103 req/s, p95 104 ms |    707 req/s, p95 16 ms | 6.9× throughput; 85% lower p95       |
| **Deep-offset catalog browse (c=10)**           |  67 req/s, p95 161 ms |    263 req/s, p95 41 ms | 3.9× throughput; 75% lower p95       |
| **Filtered catalog browse (c=10)**              |  115 req/s, p95 93 ms |    147 req/s, p95 72 ms | 28% higher throughput                |
| **Discover (c=10)**                             |  25 req/s, p95 522 ms |    52 req/s, p95 222 ms | 2.1× throughput; 57% lower p95       |
| **Mixed traffic (c=10)**                        | 107 req/s, p95 356 ms |   291 req/s, p95 109 ms | 2.7× throughput; 69% lower p95       |
| **Similar titles, 50,000 titles**               |              29.75 ms |                13.39 ms | 2.2× faster                          |
| **Library list, 50,000 files (c=10)**           | 133 req/s, p95 139 ms | 2,478 req/s, p95 7.1 ms | 18.6× throughput; 95% lower p95      |
| **Library detail, 50,000 files (c=10)**         | 133 req/s, p95 139 ms | 2,698 req/s, p95 6.6 ms | 20.3× throughput; 95% lower p95      |
| **Admin dashboard, 50,000 titles (c=10)**       |  37 req/s, p95 319 ms |    59 req/s, p95 203 ms | 59% higher throughput; 36% lower p95 |
| **Typed title browsing**                        |               0.14 ms |                 0.03 ms | 4.7× faster                          |
| **Unfiltered newest browsing**                  |               0.14 ms |                 0.02 ms | 7× faster                            |
| **Descending browsing**                         |               0.13 ms |                 0.02 ms | 6.5× faster                          |
| **Smart-play batch, 50 titles**                 |               1.15 ms |                 1.08 ms | 6% faster                            |
| **Marking 40 files as watched**                 |        121 statements |            4 statements | 97% fewer                            |
| **Importing markers for 50 files**              |        300 statements |            5 statements | 98% fewer                            |
| **Trickplay artifact lookup, 200 files**        |               15.2 ms |                  0.5 ms | 27.8× faster                         |
| **Trickplay generation**                        |             17,390 ms |                6,524 ms | 2.67× faster                         |
| **Large library scan peak memory (100k files)** |            165–166 MB |              148–150 MB | ~10% less                            |
| **Database maintenance, 20,000 rows**           |               30.6 ms |                  9.6 ms | 69% less time                        |
| **Longest maintenance stall**                   |               25.6 ms |                  0.1 ms | 99.6% shorter                        |
| **64 KB response-body copy**                    |               0.88 ms |                0.015 ms | 58.7× faster                         |
| **Plugin manifest read on cache miss**          |              0.405 ms |                0.022 ms | 18× faster                           |

# v1.3.3

## Fixes

### Plugins & integrations

- **Fixed plugin pages and dialogs showing 404** — plugin data requests sent with GET, such as the trailer dialog, return the plugin's content again.

# v1.3.4

## Fixes

### Catalog & lists

- **Fixed pagination of titles sorted by creation date** — the second page of a list sorted by `createdAt` descending returned the first page again, so library grids repeated the same titles and admin catalog paging never advanced.
- **Image refreshes stop when the admin disconnects** — a closed bulk-refresh request no longer keeps downloading and encoding artwork in the background.
- **Large orphan purges and catalog-wide refresh enqueues yield between pages** — the HTTP listener keeps answering while these admin sweeps run.

### Playback & storage

- **Hung storage no longer wedges playback** — file stats, playlist reads, segment waits and temp cleanup have deadlines, so a dead NFS/CIFS mount fails the operation instead of holding a session, its seek lock and its capacity slot forever.
- **Subtitle extraction is bounded** — a stalled FFmpeg decode releases its extraction slot, and deleting or editing a subtitle no longer waits on it forever.
- **On-demand media checks are bounded** — the decode duration is capped, FFmpeg has a deadline, and closing the request stops the work.

### Scanning & libraries

- **A path-scoped scan compares removals against that path's own rows** — a partially mounted multi-path library can no longer purge a smaller path while staying below the library-wide mass-removal threshold.
- **Unreachable library roots short-circuit removal checks** — a scan no longer spends one 15-second timeout per file after it already knows the storage is unavailable.
- **Directory reads and watcher startup are bounded** — sidecar reads, log walks and watcher reconciliation survive a hung mount, and watcher startup no longer delays `app.listen` by 15 seconds per path.
- **Continuous filesystem activity eventually triggers a scan** — the debounce now has a maximum deferral instead of waiting for a quiet window that a growing download never provides.

### Workers & plugins

- **Plugin setup and route handlers are time-boxed** — a plugin that never answers returns a timeout instead of blocking the global lifecycle lock or the admin panel.
- **Metadata and subtitle provider calls have a deadline** — one hung provider no longer poisons the in-flight cache for every later lookup.
- **Plugin HTTP calls have a deadline** — a plugin's outbound request cannot keep an install, refresh or route handler alive forever.
- **Worker shutdown waits for the poll in flight** — jobs can no longer start after the drain snapshot, and retry delays are capped at one day.
- **Interrupted downloads stay resumable** — server rescue or shutdown leaves the row pending instead of marking it failed and making the requeued job a no-op.
- **Plugin package staging uses the data disk** — installing a large package no longer fills a RAM-backed `/tmp` on NAS and container hosts. Package and update archives are extracted on a worker thread, so the server keeps answering during unpacking.

### Realtime

- **Idle WebSocket clients get a server heartbeat** — a client that only listens is no longer disconnected every minute for not sending its own ping.
- **Realtime connections are capped per user and server-wide** — a buggy client or account cannot open sockets until the process runs out of memory.

### Updates & maintenance

- **SQLite integrity checks no longer freeze the server** — `quick_check` runs in a child process with a deadline.
- **Support log bundles are capped** — the bundle stops at a fixed size and honours client disconnects instead of reading every log into memory.
- **Updates restart correctly under both systemd scopes** — the unit manager owns the stop/start pair, so its `SIGTERM` no longer forces an early exit.
- **A cleanup failure no longer turns a successful update into a failed one.**
- **Expired authentication sessions are pruned daily** instead of accumulating until their token is presented again.

# v1.3.5

## Fixes

- **Bulk catalog scans no longer starve HTTP requests.** Enqueueing a large audit now yields to pending work between pages, so heartbeats and other requests stay responsive while the scan runs.
- **Release checks no longer fail with HTTP 403.** The GitHub API needs a User-Agent header, which the update check now sends.
- **A killed stream now logs why ffmpeg died.** An unexpected signal is reported as an error with ffmpeg's last output lines, and the playlist failure carries the same detail. Exit code 137 no longer appears without its cause.
- **Periodic cleanup no longer deletes preview scratch files while they are being written.** The sweep of the transcode directory now leaves `.tmp` untouched; only startup cleanup removes leftovers from crashed workers. Previews no longer fail with an empty sprite or a missing output file when the sweep runs.
- **Bare-host and scheme-less wildcard origins now match both HTTP and HTTPS.** An entry such as `example.com` or `*.lan:3000` in `APP_ALLOWED_ORIGINS` or `network.allowedOrigins` was accepted by validation but never matched the browser origin. The same applies to wildcard entries without a scheme.
- **Preview generation can no longer exhaust a server's memory.** Each trickplay frame is decoded in its own short-lived process and the tiles are assembled afterwards, instead of opening one decoder per tile inside a single ffmpeg command. Memory now stays bounded regardless of the title's length or resolution.
- **A file that hangs the library storage is skipped instead of retried forever.** Repeated read timeouts block that file, and several distinct failures degrade its mount for a cooldown while the rest of the queue continues.
- **A restart no longer resurrects a poisoned preview job.** A trickplay task that has spent its attempt budget fails instead of being requeued on every server restart.
- **A failed preview run keeps the previous previews.** The new generation replaces the old one only after it completes, so a storage hiccup no longer leaves playback without trickplay data.
- **Memory alerts on ZFS hosts reflect actual pressure.** Reclaimable ZFS ARC memory is counted as available instead of being reported as used RAM.
- **Background preview generation yields to the server.** It waits while memory pressure is critical, renders one grid at a time on small hosts, and pauses briefly between files.
- **A frozen server is restarted by systemd.** With `WatchdogSec` enabled, the server sends a heartbeat from its event loop; a loop blocked by a hung disk is restarted instead of leaving the machine unresponsive.
- **A cancelled request no longer slows down every later identical request.** Requests that lost their leader now lead a fresh group instead of waiting for a leader that never answered.
- **Configured memory and disk thresholds now control throttling and server rescue.** Previously they only raised alerts, so lowering a threshold did not actually pause background work.
- **A stream that fails to start no longer leaves its encoder running.** The process is stopped before its temporary output directory is removed.
- **A worker that ignores its abort can no longer hold a concurrency slot forever.** Extending a timeout after an abort is ignored, so the slot is reclaimed on schedule.
- **Container CPU accounting recovers after a temporary cgroup read failure.** A single unreadable counter no longer switches CPU pressure to host-wide readings for the rest of the process lifetime.
- **Container memory limits are refreshed periodically.** Raising or lowering a container's memory quota is now reflected in resource budgets without a restart.
- **Scheduled workers no longer queue a duplicate for every missed interval.** A run that outlives its schedule keeps the next runs waiting instead of piling up.
- **Worker cancellation reports each job once.** Running jobs are no longer counted in both the in-memory and the database total.
- **Resource history is bounded while it is read.** Charts and exports no longer load every stored sample into memory, and the history window no longer exceeds the retention period.
- **Changing resource settings applies the new budgets immediately.** Derived concurrency and timeout values no longer keep the old values for a short cache window.
- **Scrubbing reuses one media probe for nearby positions.** Seeks within the same two-second window no longer each start a new probe process.
- **Streaming FFmpeg processes do not read standard input.** A long-lived transcode cannot react to interactive input from its parent.
- **Shutting down no longer emits session-ended notifications to a disconnected realtime service.** Sessions are closed before the realtime connections they notify.

# v1.3.6

## Fixes

- **Season sidecar snapshots are read back as seasons.** A `seasonNN-reelvault.nfo` file was classified as an episode on import, so the season's metadata was applied to the wrong title.
- **Bare-string WebSocket pings now obey the same size and rate limits as JSON pings.** The short `ping` frame bypassed both checks.
- **An unrelated database error is no longer reported as an identity conflict.** Stable-key upserts now surface the original error instead of silently running a reconciliation write.
- **Profile preference writes no longer expose pre-commit values to other requests.** Cache invalidation now happens after the transaction commits.
- **Load-test rate-limit overrides take effect again.** `REELVAULT_RATE_LIMIT_GLOBAL_MAX`, `REELVAULT_RATE_LIMIT_ROUTE_MULTIPLIER` and `REELVAULT_LOGIN_ACCOUNT_MAX_ATTEMPTS` were ignored; when set, they now override the matching server setting.
- **Secrets nested deep inside a log entry are redacted.** Parts of a log entry nested more than eight levels deep are replaced with `[MaxDepth]` instead of being written as-is.
- **Removing a container memory limit is noticed while the server runs.** The memory budget follows the new limit on the next refresh instead of keeping the old cap.
- **Rate-limit route overrides with an extra `=` are ignored at runtime, as the settings page already rejects them.**
- **A pinned hardware accelerator that fails its startup test falls back to software encoding.** It was still used for transcodes.
- **A failed keyframe probe is retried.** Seeking no longer treats the file as having no keyframes for 30 minutes after one failed probe.
- **Paginated lists without a sort order no longer repeat or skip rows between pages.**
- **Optional metadata fields can be cleared.** `PATCH /metadata/:id` accepts `null` for the original title, overview, tagline, status, budget and revenue and stores it; the admin editor could not empty these fields before.
- **Plugin code blocks are accepted.** A declarative plugin screen with a read-only `code` block (the bug-reports detail dialog uses one) failed manifest validation; every node type the SDK supports is now accepted.
- **Plugin dashboard sections must be elements.** A `dashboard-section` slot entry with an action passed validation but never appeared on the dashboard; it is now refused when the plugin loads.
- **Search results of plugins for regular users** no longer point at a plugin page they cannot open.
- **Admin-set profile PINs work.** An administrator could give a profile a PIN of 9 to 32 characters, which the profile switch then refused; admin PINs now follow the same 4–8 character rule.
- **A show with new episodes can be listed as recently added.** The metadata list accepts `sortBy=recentlyAdded`, which orders titles by the newest file linked to them. `createdAt` only records when the title was first inserted, so an existing show never moved up when episodes were added.
- **Expired cached API responses are released from memory.** They stayed resident until the cache ran out of room.
- **A retried playback request no longer starts a second session.** A retry that arrives while the first request is still starting, with the idempotency cache full, now shares the first request, and a retry that changes only the HDR transfer settings is reported as a conflict.
- **An uploaded image with an unreadable optimized result is refused before it is stored.**
- **Image cache cleanup also evicts files written while a cleanup pass was running.**
- **A deleted media file's duration is no longer served from cache.**
- **The insights day list no longer skips a day across a daylight-saving change.**
- **Global search returns at most the requested number of titles.** Typo-tolerant matches could push the result past the limit.
- **A profile update is no longer undone by a concurrent read.** A stale copy of the profile could stay cached for its full lifetime.
- **New regular episodes that share a number with a special are reported as new.** Their new-episode notification was suppressed.
- **New-episode notifications reach open apps live, like other notifications.**
- **Revoking a session or resetting a password takes effect immediately.** Revoked sessions kept working until the session cache expired, and their live connections stayed open.
- **Marking a title watched by hand behaves like finishing it.** It now also removes the title from the watchlist when the profile has that setting on.
- **The yearly wrap-up counts every movie and episode watched,** not only the five most watched titles.
- **Resetting settings with an unknown key returns an error,** as saving them already did.
- **Profile-scoped insight caches no longer grow without bound.**
- **The database restore audit entry names the administrator who ran it.**
- **A failed update check is retried after 15 minutes** instead of waiting six hours.
- **A rollback that fails immediately is reported as failed,** not as started.
- **Update history settles every interrupted run after a restart,** even when one of them fails to save.
- **A library path on a hung mount is reported as missing after the stat timeout** instead of stalling the library health check.
- **The audit entry for a title merge records the merged title's final state.**
- **A failed lookup of a library's metadata language is not cached as "no override".** Deleting a library also clears its cached language override.
- **Collection names are trimmed on creation, as they are on rename.**
- **Refreshing an episode keeps its title when the provider returns an empty one.**
- **Next-episode suggestions and Continue Watching follow absolute episode numbering for shows that use it.**
- **A worker job whose handler ignores its timeout is recorded as a failed run and reported to administrators.**
- **Disk usage at the critical threshold raises a critical alert, and a warning no longer suppresses a following critical alert.**
- **Scheduled workers without their own timeout report the server's default timeout** (5 minutes instead of 1).
- **Plugins keep the HTTP routes they registered earlier when they register more.**
- **A reloaded or disabled metadata provider no longer serves its earlier lookup results.**
- **Uninstalling a plugin with an unreadable lockfile reports the error and keeps the plugin's data.**
- **Plugin packages are checked more strictly on install.** A missing interface schema file is flagged during validation, a tar archive with conflicting paths fails with the same error as a zip archive, and a plugin that registers the same provider twice is refused without partial registration.
- **Plugin ffmpeg analysis can only write inside the managed directories.** Every output argument is checked, not just the last one, and options that write a file named by their value are refused.
- **Local metadata import recognizes more season folder names.** `Sezon 1`, `S1` and `Specials` folders are read like `Season 1`, matching library scanning.
- **Episodes under a generic folder such as `tv` or `downloads` take the show title from the file name** instead of the folder name.
- **A show folder placed directly in a library keeps its series metadata file inside the show folder,** not in the library root.
- **The offline catalog rebuild no longer stores `0-01-01` as the release date of titles without a year.**
- **Two scans of the same file with different duplicate-check settings no longer share one result.**
- **Subtitle searches no longer send a wrong release year** when a title's release date does not start with a four-digit year.
- **Refreshing FFmpeg capabilities in the admin panel also clears cached probe results,** so a replaced binary is picked up without a restart.
- **Admin log file names containing `..` are refused** instead of being rewritten to a path inside the logs folder.
- **Concurrent identical requests all receive the first request's status code,** for example `202` instead of `200` with a wrapped body.
- **The HLS playlist and stream-preference endpoints apply the stream-access policy,** as the other playback endpoints already did.
- **Log cleanup stops when the admin cancels the request.**

# v1.3.7

## Fixes

- **The resources page no longer freezes the server.** Its history query re-ran a window function for every row and returned the whole day of samples instead of the requested point budget, blocking the event loop for tens of seconds.
- **Server updates no longer hang after a successful install.** When a systemd unit was installed but systemd did not start the running process, the restart request never reached it and the update stayed on the database backup step until the server was reset.
- **Database maintenance no longer waits forever on a stuck child process.** A backup or integrity check now has a deadline even when the process cannot be killed.

# v1.3.8

### Fixes

- **Episodes resume where you stopped.** Opening an episode started it from the beginning instead of the saved position.
- **Starting the player no longer erases saved progress.** A heartbeat sent before the player reached the saved position could reset it to zero.
- **A show stays in Continue Watching after moving to the next episode.** It disappeared until the new episode had been watched for a few minutes.
- **Resuming from another version of a file no longer jumps to the end.** A position saved on a version of a different length is no longer applied to the file being opened.

# v1.3.9

### Features

- **Discover recommends movies and shows separately.** Each type is ranked on its own, so a profile that mostly watches movies still gets a full show row when shows match its taste. The combined `recommendations` list stays for older clients.
- **Every recommendation says why it was picked.** The reason is the same collection, a shared crew member (with the job name the metadata provider uses), a closely matching watched title, a shared cast member, a shared theme or the main genre. It is sent as a kind and labels, so each client builds the sentence in its own language.
- **Recommendations follow what the profile actually watches.** They are built from the themes and credits of watched titles, weighted by how much of each title was watched, how recently, the profile's ratings and its watchlist.
- **Recommendations work with any metadata provider.** Crew credits count whatever the provider calls the job and in any language: how much a job says about a title is measured from the library itself, so a director or composer counts and a crowd of stunt performers does not.

### Fixes

- **Recommendations no longer drift to unrelated popular titles.** A profile watching medical and racing shows was offered thrillers such as Shutter Island and Sherlock; a title now has to share a specific theme, credit or collection with the watched titles, or closely match one of them.
- **Mood tags alone no longer qualify a title.** Two broad tags such as "intimate" and "compassionate", one rare tag on a title that resembles nothing watched, or a title sharing no genre with the profile (an animated family film for a teen drama profile) used to be enough.
- **One franchise no longer fills a recommendation row.** A row shows at most one title per collection, even when few titles match.
- **A well-rated or newly added title no longer outranks a closer match.** Rating, freshness and release year now only order titles that match about equally well.
- **A rarely watched type no longer gets a row padded with popular titles.** It shows only titles that match.
- **Disliked titles stay out of recommendations, and titles similar to them rank lower.**
- **Ratings on a 100-point scale no longer skew the ranking.** Every rating is converted to a 10-point scale first.
- **A profile with only weak matches gets a shorter list** instead of one filled with unrelated popular titles.
- **Titles known only from playback progress keep their real watch date** instead of all counting as equally recent.
- **Similar titles count shared actors again.** The cast was filtered by a role name that metadata providers do not send, so a shared lead actor never raised a title in the list.
- **Similar titles no longer treat assistants and cinematographers as directors.** Any crew job containing "Director" got the full director bonus; a shared crew member now counts by how much the job says about a title, whatever the provider calls it.

# v1.4.0

### Features

- **Library images** — administrators can upload, replace and remove an image for each library. The image keeps its source aspect ratio (bounded to 1024×1024), so clients decide how to frame it. Library navigation and lists show it, falling back to the library name's initials when there is none. Replacing or deleting a library cleans up its unreferenced image row.
- **User data can be adopted after a database reset** — an admin CLI restores ratings, watchlist, viewing history, progress and preferences from a verified backup using explicit owner mappings, with dry-run plans and per-item conflict reports. Nothing is inferred from email, profile name or imported ids.
- **Destructive actions are preview-first** — settings import/reset, database restore and update install/rollback show a server-derived plan, require an explicit confirmation bound to that plan, and report live progress. A restore audit entry now survives the database swap.
- **Per-library policies with inheritance** — administrators can override downloads, metadata refresh, artwork, recognition strategy, scanner depth/ignore rules and NFO lookup per library or path, with `null` meaning inherit.
- **Flexible sign-in and rating-limited profiles** — two-factor enforcement can target administrators or all accounts with an enrollment grace period, registration supports open/invite/domain-allowlist modes, and profiles under a rating-limiting policy see only allowed titles in Discover, Top 10 and Upcoming.
- **More operational settings** — worker retries, backoff and grace periods, streaming timeouts, playback thresholds, notification timing and channel delivery are administrator settings with safe bounds instead of fixed constants.
- **Offline copies and artwork survive a fresh database** — downloads, uploaded subtitles and images are keyed by the source path or owner identity with a manifest, and can be adopted back into a new database instead of being re-downloaded or deleted. Administrators get dry-run commands and orphan reports for each.
- **Preview-first administration** — image-cache purges, worker cancel-all, bulk session revocation, live-session termination and plugin uninstall now support dry runs and per-item results; destructive uninstall requires the plugin id as confirmation.
- **Trickplay survives a fresh database** — when the same libraries are imported again, previews already on disk are reused instead of every file regenerating them. New previews can be stored centrally or beside their videos, selected globally and overridden per library or library path; automatic generation can be disabled per library. An `admin:trickplay-storage` command moves existing generations between the two locations and reports orphaned files.
- **Extracted subtitle cache survives a fresh database** — WebVTT renditions of embedded tracks are keyed by the video path with a manifest, so re-importing the same libraries reuses them instead of extracting again. Administrators can store them centrally or beside the videos, globally or per library.
- **Generated-file maintenance panel** — administrators can see where preview generations live, preview and apply a move between central and sidecar storage, and review or remove orphaned preview directories with confirmation.
- **Trickplay tuning in settings** — memory threshold, per-file cooldown, ffmpeg timeouts and sprite/frame concurrency multipliers are now administrator settings with safe bounds instead of fixed constants.
- **Schema-only plugin slots** — `ui.json` slot contributions accept an inline `schema` or a `schemaRef` like pages and dialogs, use the same schema validation and are inlined into the aggregated manifest. Dashboard sections can now be filled without a custom-element bundle.
- **Plugin permission consent** — plugins using manifest v2 stay disabled until an administrator approves the permissions they request and the reasons for them. Changing a declared capability or reason revokes the approval until it is renewed, and approvals and revocations appear in the audit log. Older plugins keep loading without a consent step. An approval now also fingerprints the plugin's declared outbound hosts, quotas, route access, providers, operations and CSP sources; changing any of them requires a fresh approval, including once after upgrading.
- **Plugin contribution view** — `GET /admin/plugins/:id/contributions` compares the manifest's declared routes, events, jobs, operations, providers and services with what the plugin registered at runtime, and reports the runtime-only hooks and access policies plus live storage and HTTP quota use. The plugin page shows the same view, so an operator can audit a plugin's surface without reading server internals.
- **Plugin search interception** — plugins can rewrite a universal-search query before the core search runs, or reorder and replace the returned page. Queries and responses that break the search contract are refused with stable validation codes.
- **Projected media-file track counts** — media-file reads accept `fields=audioStreamCount,subtitleCount` and answer each requested count with one grouped statement instead of loading and serializing the stream rows. The admin list's 50-row page drops from **93,641 → 5,641 B** and a 500-row page from **936,891 → 56,891 B** (−94%) with the same statement count. Files with no tracks report zero, and responses that do not request a count are unchanged.
- **Stable codes for background and plugin failures** — scans, media refresh, downloads, trickplay, image work, plugin route validation and timed-out jobs now report specific codes with safe parameters instead of a generic internal error, so clients can translate them.
- **Administrator-defined profile policies** — "Kids" is no longer a fixed flag. Administrators create named policies (`/admin/profile-policies`) from rules defined in code: limit content to an allow-list of ratings (any rating system, including FSK or a house scale), show or hide unrated titles, block playback, block downloads, block profile creation and lock profile switching. A profile points at one policy or none. Rules live in a registry and policies store them as one JSON column, so a new rule needs no migration. Kids, Teens, Browse only and No downloads are templates, and `profiles.policies.seedDefaults` (on by default) creates Kids and Teens on first start; it replaces `profiles.kids.maxContentRating` and `profiles.kids.includeUnrated`. The rating limit applies to search, title details, discovery, random picks, Continue Watching, watchlist and history before paging or projection. `/me` and bootstrap carry the effective policy, and `GET /profiles/policies` lists what a profile can be given.
- **Restricted profiles cannot lift their own limits** — while a profile under a policy is active, it may edit only its own name and avatar: it cannot change PINs, change any profile's policy or delete profiles. Changing a policy or deleting a restricted profile needs an active unrestricted profile. Profile creation is blocked by the active profile's policy instead of by any restricted profile on the account. Leaving a switch-locked profile needs the target's PIN unless the target uses the same policy (`profile.switch_locked`, which replaces `profile.kids_switch_locked`). The lock is held by the sign-in session on the server, so dropping the profile cookie, or pointing it at a profile without a PIN, no longer leaves a switch-locked profile; a permitted switch, signing out, or the policy losing its lock releases it. A switch-locked profile on an administrator account also loses admin access: the admin routes answer `auth.admin_profile_restricted` and bootstrap offers it only the self-service permissions, so it cannot open the admin panel and lift its own policy.
- **Plugins can add profile policy rules** — the `profilePolicy` capability lets a plugin define rules under `plugin.<id>.`, with an optional label and description. They appear in the admin policy editor next to core rules, disappear while the plugin is disabled without losing stored values, and `getForProfile()` returns a profile's effective rules.

- **Universal search** — `GET /v1/search` searches titles, people, collections, genres, keywords and companies in one ranked, paginated page. Exact and prefix title hits come first, followed by full-text matches and other entity kinds; results support type filters, paging and field projection. The older global search endpoint keeps working but is marked deprecated. Episodes are not returned as standalone hits; open the matching series to reach them.
- **Database backup manifests** — new backups carry a sidecar with a SHA-256 checksum, byte size, creation time, server version and applied migration tags. Admins see each backup as valid, legacy or invalid, and restores refuse a backup whose manifest no longer matches while older backups without a manifest still restore after a SQLite check.

- **Titles record whether they have a poster.** Adding or replacing artwork keeps the flag current, so poster-only lists read it from the title itself instead of probing every title's images.
- **Logo artwork** — providers can offer logos, and logos can be selected or uploaded and stored and exposed alongside posters and backdrops. Clear-logo and banner files remain unsupported, and poster and backdrop handling is unchanged.
- **Public bootstrap endpoint** — `GET /v1/bootstrap` gives clients the server version and contract version, first-run setup state, the signed-in session with its permissions and navigation ids, and effective profile preferences in one unauthenticated request. Anonymous callers get a full payload with a null session.
- **Server-owned role permissions** — the server publishes the permissions each role holds, so clients no longer decide what an account may see. Administrators receive every permission; regular accounts receive playback and their own watchlist.
- **Titles store one comparable rating.** The best-voted provider rating is normalized to a 10-point scale and kept current when ratings change, so rating filters and sorts read a single value from the title.
- **Catalog lists accept the 1.4.0 filters and sorts.** Titles can be narrowed by text, decade, release or addition date, poster and file availability, watchlist membership, country, status, genre (any or all), excluded genres, rating, runtime and last-watched window, and sorted by rating, runtime and addition date. Profile-only filters always use the signed-in viewer's profile. The last-watched window remains a filter; a last-watched sort is refused with the shared validation error because it is per profile and has no global index (the SDK schema still lists it until its next release).
- **Faceted counts for the catalog** — `GET /v1/metadata/facets` returns genre, decade, library, watched, rating and poster counts (plus optional year, type and status) for the supplied list filters. Every facet ignores its own filter, so selecting a value keeps the other buckets available, and watch and rating counts use only the active profile.
- **Resolution and language facets** — catalog facets also bucket titles by resolution (480p, 720p, 1080p, 2160p or other), audio language and subtitle language, and an `unwatchedFirst` sort puts unwatched titles ahead of watched ones. The same names work as list filters, using the same resolution buckets and case-insensitive language codes as the facets.
- **Merge and split titles** — administrators can preview and merge duplicate titles, keeping the chosen target and moving files, ratings, history and external ids, or split one title into separate library or folder groups. Both actions preview their counts and conflicts before anything is written.
- **Library grouping and folders-first ordering** — catalog lists can group by decade or genre with whole-result counts per group, or order by library folder before the requested title sort.
- **Redacted diagnostic bundle** — administrators can download `GET /admin/diagnostics` as a zip containing build and redacted environment details, hardware and resource state, FFmpeg capabilities, active stream and job counts, a bounded log tail and recent errors, plus a README and manifest with entry counts. Secrets, tokens, cookies and home paths are replaced with placeholders, and the database and media files are never included.
- **Discover stays responsive after library changes** — recommendation data is now rebuilt in the background, so Discover serves the previous results immediately and catches up shortly after. Updates that only change images no longer trigger a rebuild.
- **Content rating and comparable user ratings** — titles keep a content/advisory rating and user ratings a 0–10 `ratingValue`. The value is exposed on titles, rating lists and playback progress, can be written through the plugin metadata-write capability, and can be set with `POST /me/ratings` or updated with `PUT /me/ratings/:metadataId`, deriving the liked/disliked bucket from fixed boundaries or rejecting a conflicting bucket.
- **Upcoming and random discovery** — Discover offers a calendar of upcoming releases and a random movie, show or episode pick, with type and library filters.
- **Batch watch status** — `GET /me/watch-statuses?ids=…` tells, for up to 500 titles at once, whether the active profile has watched, started or not started each one, with how far along a started title is. A series counts as watched only when every episode is watched.
- **Media-file list filters** — file lists now support free-text search, availability and default flags, inclusive size, duration, bitrate and add-date ranges, container format, resolution, HDR type, video/audio codecs and audio/subtitle language, plus sorting by duration, bitrate and resolution.
- **Validated plugin manifest v2 fields** — plugins may declare `apiVersion`, `isolation`, permission requests with reasons, outbound hosts, quotas, a checksum and a signature; malformed or unsupported declarations are refused when a package is checked, installed or loaded.
- **Watchlist sorting by title, year or release date** — `GET /me/watchlist` accepts `sortBy=title`, `year` and `releaseDate` alongside the existing timestamp sorts, in ascending or descending order.
- **Smart-play suggestions carry display metadata.** Next-episode suggestions include the season, episode number, episode title, series title and release year; movie suggestions include the title and year. Players can label what plays next without a second catalog lookup.
- **Plugins can authorize and end playback.** Plugins declaring `playbackAuthorize` can refuse a session before it starts or terminate a running one; plugins can also observe pause, resume and completion events. Download and subtitle access checks now receive their own resource kind.
- **Backup health alerts** — every new backup is verified with SQLite's quick check and its manifest, and administrators are notified once per failure window when verification fails. A backup that has gone without a verified success for twice its schedule is reported with `backup.stale` and the age of the last success; a later verified backup clears the alert. `/metrics` now exposes the backup worker's last run and last verified success.
- **Upload size ceiling** — images and database backups now honor a 50 MiB ceiling; a larger upload returns a stable validation error instead of dropping the connection.
- **Orphan metadata purge as an operation** — purging orphan metadata runs as a background operation with progress reporting and cancellation.
- **Crash-resumable library deletion** — library deletion records a marker and cursor so it resumes after a restart, and its finalize step is idempotent.
- **Notification and update-history retention** — administrators can set retention in days for both (`0` keeps everything, default `180`); the daily prune runs in bounded chunks.
- **Storage-health circuit breaker** — degraded mounts fail fast with `storage.unavailable` and are probed for recovery; administrators see the state in a redacted diagnostics section and can include it in the support bundle.
- **Async-safe administration** — backup verification runs in a child process, log bundles are zipped in a worker thread, and a restore can be aborted before the database swap.
- **True all-time insights** — `range=all` covers the whole history, reports a null previous period when none applies, and caps the chart at 30 days.
- **Keyset cursors for deep catalog pages** — deeper catalog pages use cursors, and offsets above 10,000 are rejected with `validation.pagination_offset_exceeded` before any SQL runs.
- **Unknown-worker janitor** — pending jobs for an unregistered worker are terminalized after a 30-second grace period with `worker.unregistered`.

#### Query, pagination & filters

- **Unified list queries** — growing lists share one page envelope with `hasMore` on every page and consistent pagination, field projection, sorting, search and facet parameters across routes. Admin lists accept typed query contracts for their filters and paging.
- **Server-driven filter options** — catalog lists expose their available filter values and counts, and those options are refreshed when libraries change. Expensive catalog reads have their own request budget.
- **RFC 9457 problem details** — error responses add `type`, `title`, `status`, `detail` and `instance` alongside the existing status code, error code and parameters, with validation pointers on invalid input.

#### Catalog, facets & playback

- **Chapters on media files** — chapters detected while a file is ingested are stored and exposed on file and playback views.
- **Playback event retention** — a session that ends without a completion writes one idempotent stop or completion event, and older events are pruned on a configurable schedule.
- **Per-segment playback rules** — intro, recap and credits segments can be set to auto-skip, ask or never in playback decisions.
- **Quality profiles and downgrade reasons** — playback decisions select a LAN or WAN quality profile and report a dedicated reason when a bitrate cap forces a lower quality.
- **Specials and Next Up rules** — a profile can keep specials apart, in season zero or hidden, and exclude series from Next Up, cap how far back it looks, or mark a series as being rewatched.
- **Per-series episode ordering** — a series can be ordered by air date, DVD numbering, absolute numbering or a manual episode list, and that order is used by episode lists, Continue Watching and up-next suggestions.
- **Tri-state audio language preference** — a profile can keep its language, always use the file's original/default track, or pin a language per title. `pinned` remains the default and keeps the previous per-title → profile → server order; `profile` ignores a per-title choice, and `original` ignores both. An explicit stream choice for one session still wins.
- **Audio-description and subtitle flags** — subtitle and stream projections expose probed audio-description and subtitle flags, so clients can label described and subtitle tracks without inferring them from codec metadata.
- **Video color range** — media files store and expose each video stream's color range, including in playback diagnostics.
- **Subtitle delay per file and series** — a saved subtitle delay can be set for one media file or for a whole series and is carried into the playback view and newly created sessions.
- **Up-next queue, session position, neighbors and series progress** — playback exposes the server's up-next queue, the current session's position in that queue, the previous and next episode of a played episode, and a series progress summary.

#### Watchlist & history

- **Server-side watchlist and history** — watchlist and watched-history lists are filtered and sorted on the server instead of downloading a full list for local filtering.
- **Title viewing history** — a title's history lists its recorded viewing days and play count, and an administrator can add or remove a viewing with its date.
- **Watch-history export** — the active profile's history can be downloaded as CSV or JSON with optional date bounds.
- **Continue Watching sorting and pins** — Continue Watching can be sorted by last played, title or addition date, titles can be pinned to the top, and paused rows can be included explicitly with their dismissal time.

#### Plugins, admin & operations

- **Prometheus metrics** — a metrics endpoint exposes process, stream, queue, catalog and backup series to administrators or a configured bearer token.
- **Pre-major readiness checklist** — a read-only admin report summarizes backups, active streams and recorded viewing days before a major version change.
- **Worker failure details** — admin worker operations expose the failing job's stable code and a short failure detail instead of a generic error.
- **Announcement banner settings** — administrators can configure a dismissible announcement with a link, including relative links.
- **Restore preview and path remap** — administrators can preview a backup before restoring it and remap library paths from that backup during the restore.
- **Orphan sidecar management** — orphan NFO, subtitle and artwork sidecars can be listed, exported, moved into a library folder or deleted, with moves confined to active library roots.
- **Sidecar rebuild and save** — managed NFO documents can be rebuilt for a library or selected titles, or saved for one title on demand, with a dry run, `.bak` backups and a no-overwrite mode.
- **Incremental scans and scan summaries** — scans can run in an incremental mode that reports analyzed, changed, skipped and failed files, and scan operations persist their phase and counters.
- **Per-library scan deadlines** — a library can cap how long one scan may spend discovering and enqueueing files. When the deadline passes, the scan stops cleanly with a `timed_out` phase and the counters reached so far; already queued ingest jobs continue and the retained checkpoint lets the next scan resume without duplicates.
- **New-title and new-episode badges** — catalog rows expose the newest media timestamp and whether a title is new or a series gained an episode. Administrators choose how many days the badge stays visible (`catalog.newContentWindowDays`, default 14, `0` disables it); movies are always reported as new titles, never as new episodes.
- **Metadata and media write host capabilities** — plugins declaring `metadataWrite` or `mediaWrite` can update titles, ratings, tags and watch state and relocate media files, with host-enforced capability consent and audit context.
- **Plugin authentication providers** — plugins declaring `authProvider` can register sign-in providers. A public endpoint lists only their ids and display names, and login maps a successful provider response to an existing user by email or stored external id with a per-provider rate limit. Accounts with two-factor authentication enabled are refused with `auth.two_factor_required` and must use the password plus TOTP flow.
- **Offsite backup targets** — administrators can configure backup targets that replicate backups offsite; stored secrets are never returned by the target listing.
- **Replayable realtime events** — every server event carries a schema version, a monotonic sequence and a timestamp. A reconnecting client asks for the events it missed, receives them once and in order, then a completion marker; an unrecoverable gap tells it to refresh instead. Authorization is rechecked for every replayed event.
- **Server-owned actions on DTOs** — catalog and admin responses carry per-object allowed/reason action decisions, so clients can render only the actions a viewer may take.
- **One review queue** — files a scan could not ingest, suspect metadata matches from the match audit, and FFmpeg decode errors now share one queue at `/admin/curation/findings`, with a `source` filter (`scan`, `audit`, `decode`). The audit (`POST /admin/curation/audit`, also weekly) and the decode check (`POST /admin/curation/decode-check`, by library id) write their results into it instead of returning one-off reports: a file that looks right again leaves the queue, and an ignored finding stays ignored through later runs. Any finding can be ignored or restored (`POST /admin/curation/findings/ignore`), and the provider candidate search moved to `GET /admin/curation/findings/candidates`. Removed: `/libraries/:libraryId/scan-findings` (list, update, candidates), `/libraries/check-errors` and its status route, and `/media-files/audit` and its status route.
- **Remote-access diagnostics** — `GET /admin/network/remote-access` returns remote-access checks with stable codes and generated Caddy, nginx and environment proxy snippets, behind a rate limit.

- **Plugin manifests gate outbound HTTP** — a v2 plugin's declared `hosts` list is enforced on every `host.fetch` call in addition to the server-wide allowlist. A call to an undeclared host fails with `plugin.http.host_not_declared`; a plugin that declares no hosts keeps the previous behavior.
- **Plugins can import every SDK subpath** — the runtime shim now mirrors the installed SDK's own exports map, so `@reelvault/sdk/common/images` and any future subpath resolve without a server change.
- **Plugin providers participate in filename and NFO matching** — provider tags in file names (`[anilistid-16498]`) are read from the live provider registry, and typed NFO `<uniqueid>` values are passed through for any provider, not only tmdb/tvdb/imdb. Existing tmdb/imdb identifiers keep their priority, and a plugin provider id can resolve an existing metadata row or name an offline import.
- **Plugin quotas are enforced at the capability boundary** — a v2 manifest's `storageBytes` caps key-value entries and blobs together, and `httpRequestsPerMinute` limits plugin HTTP traffic (the fetch capability and provider initialization) in a one-minute window. A write or fetch above the declared limit fails with `plugin.storage_quota_exceeded` or `plugin.http.rate_limited` instead of being accepted silently. `cpuMsPerCall`/`memoryBytes` stay validated metadata: in-process plugins cannot be measured or isolated reliably without the ADR-0009 process boundary.
- **Plugin contributions are verified against the runtime** — a v2 manifest that declares `contributes` must register exactly those routes, events, jobs, operations, services and observable providers, and `contributes.ui` selects the UI manifest path. A missing or undeclared entry fails the load with `plugin.contributions_mismatch`, so an administrator never consents to a surface the plugin does not actually provide, and a plugin cannot register one that was not declared. Provider kinds the host cannot register yet (search, discovery, notification) stay consent metadata.

#### Downloads

- **Automatic download cleanup** — watched downloads can be deleted after a configured delay, with a preview of the affected items; pinned downloads are kept.
- **Smart series downloads** — a server-owned planner queues the first unwatched episodes of a series in order with progress reporting.
- **Paged and bulk download jobs** — download job lists are paged and filterable, and jobs can be cancelled, deleted or retried in bulk.

#### Notifications

- **Notification categories and digests** — profiles can choose notification categories, quiet hours and delivery limits, and bulk events are coalesced into digest notifications instead of being sent one by one.

### Fixes

- **Two-factor mode cannot be enabled without an enrolled administrator.** Saving `auth.twoFactorMode` as `admins` or `all` while no administrator has two-factor authentication is refused with `auth.two_factor_requires_admin`, matching the legacy enforcement switch, and no setting is stored.
- **Clearing every worker trigger stays cleared.** Removing all triggers from a worker now persists an explicit empty schedule, so the worker list and the scheduler report no next run instead of restoring the definition's default triggers, including after a restart. A worker that only has telemetry still uses its definition defaults.
- **A watchdog restart of the worker poller stays within the pool cap.** Jobs claimed by a poll that the watchdog superseded are handed back to the queue instead of being started alongside the replacement poll, so running jobs never exceed the configured global limit.
- **Plugin media moves stay inside the file's library.** A move to an absolute directory under another library's root is refused with the existing target-invalid code instead of moving the file while its database row keeps the old library.
- **Registration invites are stored and redeemed once.** Invites now live in the database, expire, can be redeemed only once across restarts and replicas, and record which administrator issued them and which account used them.
- **Resumed operations keep their task order.** Resuming a cancelled operation now links each dependent task to the re-enqueued task it follows, so a later stage cannot start before its prerequisite finishes.
- **Plugin jobs cannot exceed the retry cap.** A plugin enqueue now caps attempts at the same limit applied when the job is registered, and refuses a retry count or backoff delay that is not a finite number instead of storing it.
- **A failed startup trigger is retried.** When a worker's startup run cannot be queued during boot, the scheduler retries it on its next pass instead of waiting for a restart, and a startup that succeeded runs only once.
- **Stale job progress no longer reaches the operation.** A run that has lost its claim can no longer move its job's or the operation's progress, so a force-released attempt cannot push the operation's percentage backwards.
- **Watchlist and watched-history search use the title index.** The `q` filter now matches titles and original titles through the full-text prefix index, plus an exact title id, instead of scanning every title with a substring pattern.
- **One rejected sidecar no longer fails an offline catalog rebuild.** A document over the 2 MB cap is reported as skipped while the remaining titles still import into the rebuilt catalog.
- **Offline rebuilds import every episode of a range file.** A file named `S01E01-E03` now creates episodes 1–3, matching a normal scan, while a range longer than the supported span stays a single episode.
- **Offline rebuilds no longer import duplicate titles or scanner-ignored files.** A folder holding both the Kodi and ReelVault NFOs produces one title, and samples, hidden backups and temporary files are left out.
- **Extracted subtitle renditions are removed from every cache location.** Changing a subtitle track now drops its cached rendition from the central path-keyed tree and the sidecar folder as well as the legacy flat path, so the next read re-extracts the updated track instead of serving the old cues. Deleting a subtitle or removing its media file cleans up those files too.
- **UTF-16 and Windows-1252 subtitles are served instead of failing.** Subtitle files are decoded from their byte-order mark or legacy code page and served as UTF-8, so UTF-16 tracks no longer answer 404 and Western legacy text no longer appears as mojibake.
- **A subtitle named with `hi` alone is Hindi instead of hearing-impaired.** `Show.hi.srt` imports as Hindi (`hin`), while `Show.en.hi.srt` still marks the English track as hearing-impaired and `Show.hin.srt` keeps working.
- **Subtitle pre-extraction moves past tracks it already warmed.** A pass now selects the next uncached text tracks instead of retrying the same first eight, and its 128 MiB budget is measured from the actual central and sidecar renditions.
- **Oversized request bodies are refused before parsing.** A declared `Content-Length` above 2 MiB on an ordinary API route, or above an upload route's own cap, now answers `413 validation.payload_too_large` with the standard error envelope before authentication or JSON parsing. Plugin archive uploads advertise the same 50 MiB ceiling the transport enforces instead of an unreachable 200 MiB.
- **Concurrent requests no longer collide on a plugin-intercepted operation.** Two searches or recommendation requests running at once both complete, and both plugins run, instead of the second answering `plugin.operation_reentrant`; only a handler that re-enters the operation it is already handling is still refused.
- **Disabling or unloading a plugin ends its capabilities immediately.** A host object retained after teardown now refuses storage, artifact, marker, notification and realtime calls with `plugin.scope_disposed` instead of continuing to act.
- **A reconnecting client receives the playback-session events it missed.** Events addressed to a playback session the client subscribes to are replayed after reconnect, while another session's events stay filtered out.
- **A playback session that starts mid-segment now serves its first segment.** A session started off the segment grid no longer answers `stream.segment_obsolete` for the segment ffmpeg writes first.
- **A quality or track switch works at the session limit.** The replacement reuses the slot of the session it replaces, so the switch no longer answers `stream.limit_reached` when the profile or server is already at its cap.
- **A client that disconnects no longer logs a server failure.** Cancelled requests answer `499 client.closed_request` instead of a 500 and an error log.
- **A stream that starts during the reservation sweep is kept.** The reaper re-checks that a session still has no process before ending it, so a just-started stream is not torn down as a stale reservation.
- **Episode ranges no longer pick up technical tags as episodes.** A file such as `Show.S01E01.10bit.mkv`, `S01E01.5.1` or `S01E01.2ch` now imports as the single episode it names instead of creating episodes 1–10; only a hyphen or `E`-prefixed tail (`-E02`, `-02`, `.E02`, ` E02`) marks a range.
- **A double-episode file named `S01E01E02` imports both episodes.** The second `E`-joined number now marks a range like `S01E01-E02`, while technical tails such as `10bit` and `5.1` stay single episodes.
- **Season folders spelled with a dot, underscore or hyphen are recognized.** `Season.3`, `Season_3` and `Season-3` now place their files in the show's season instead of creating a separate show named "Season 3"; a directory named like an episode marker (`S01E01`) is still not a season folder.
- **Profiles share one finished download instead of overwriting it.** Two profiles asking for the same title and quality reuse one MP4, a second running download is refused with `downloads.in_progress`, and removing or expiring one profile's download leaves the file for any other profile that still lists it.
- **A blocked profile can no longer download a finished file** — the download-file endpoint applies the same profile policy and plugin access check as starting a download.
- **A missing or not-owned download reports `null` instead of an empty body.** Polling another profile's job or a deleted one now answers `200` with JSON `null`, matching the documented nullable status and the client's `DownloadJob | null` type.
- **Cancelling a finished download answers `409` instead of `400`.** The refusal is a state conflict, so it matches the cancel route's documented response and carries the `completed_download_cancel` code.
- **Batch plugin jobs report each item's own operation** — a handle from `jobs.enqueueMany` names the operation stored for that item, including when the item carried its own operation and another item was deduplicated.
- **Profile administration follows the same field rules** — admin-created or renamed profiles now refuse an over-long name and an avatar URL that is not a web or local image path, matching the user-facing endpoints.
- **Profile audit entries no longer contain the PIN hash** — admin profile create, update and delete snapshots record `hasPin` instead.
- **Rating policies apply to writes and aggregates** — watchlist changes, manual viewings, ratings and mark-watched now refuse a title the profile's ceiling hides, and insights, wrapped and history export filter those titles. The all-time insights window starts at the first play the profile may still see, so a hidden title cannot lower its daily average. Padded stored ratings compare consistently in SQL and in memory. The policy editor lists trimmed rating values, so a padded catalog entry cannot seed an unmatched suggestion. Removing a title a policy now hides, or marking it unwatched, remains possible.
- **Plugin playback and profile-policy reads follow the request** — an authorizer a plugin replaces after setup is honored through the capability gate, and `profilePolicies.getForProfile` may only read the request profile; background jobs keep reading the profile they name.

- **The worker-history retention setting is now honored.** Daily and weekly cleanup use the configured operation-retention days instead of a fixed seven days.
- **A cache load can no longer overwrite a newer write.** When loading finishes after a write, the written value stays in place instead of being replaced by the older value the load started with.
- **Four-digit seasons are recognized again.** A name such as `S1000E01` is parsed as season 1000, episode 1 instead of being treated as a movie.
- **Plugin history reads follow the calling request's profile.** History is now available only while handling a plugin HTTP route and is scoped to that request's profile; a different or missing profile is refused, so a plugin cannot read another profile's viewing habits or read from a background job.
- **A scheduled media audit skips an unchanged catalog.** The full audit now checks the catalog's newest media-file update against the last completed run and queues no report job when nothing changed; when files did change, one bounded report job rescans only the affected rows in paged, set-based queries instead of queueing one job per file. An explicit audit request from the admin panel still scans the whole catalog.
- **A deleted image cannot reappear from the read cache.** A read that races the delete transaction no longer re-caches the row after it is removed.
- **Parallel poster, backdrop and logo writes keep every image manifest entry.** A metadata refresh that stores several artwork types at once now leaves all of them protected for adoption instead of only the last one written.
- **The auto artifact budget uses the volume of a new media directory.** The first artifact in a directory that does not exist yet is now checked against the volume's real auto budget instead of the 100 GiB ceiling.
- **A replaced playback session is released promptly and never after shutdown.** The grace timer belongs to the streaming manager, so shutdown cancels it instead of letting it write after the database closes.
- **A playback retry no longer replays an expired idempotency entry.** Once the completed-request TTL has passed, the retry starts a fresh session even when other requests were made recently; the periodic sweep still bounds memory.
- **Cancelling a playback or trickplay request stops the underlying ffmpeg work.** Subtitle extraction now passes the caller's abort signal through to the process boundary.
- **Full and changed-path library scans agree on which files still exist.** Both paths now use one diff accumulator.
- **Log and backup files can no longer be read or deleted through symlinks that leave their folders.** The resolved real path is checked again before access, so a link planted in the logs or backups folder cannot reach a file elsewhere on disk.
- **A crafted trickplay manifest cannot reference files outside its preview directory.** Manifest keys are now treated as untrusted and must resolve inside the directory the manifest was read from, so adoption can no longer register or serve a file from elsewhere on disk.
- **A crafted subtitle cache manifest cannot copy files outside its cache directory.** Rendition file names must be plain file names, and the resolved source is checked again before copying, so adoption can no longer copy a file from elsewhere on disk.
- **Subtitle downloads reject files that are not subtitles.** The served content type comes from the file bytes rather than the stored header, so HTML and mislabelled files are refused while SRT, WebVTT and ASS keep working.
- **File probes on logs, backups and subtitles use bounded stat calls.** A stalled filesystem can no longer hold a request open indefinitely.
- **`db:check` works before the first migration.** An empty database now passes the integrity check instead of failing on a query against tables that do not exist yet. A partially migrated database still reports missing columns.
- **Health reports the real API contract version.** `/health` now sends the same version constant the bootstrap payload uses, so clients can detect a contract mismatch instead of treating the field as absent.
- **Seeking no longer serves stale video segments.** Segment URLs change with each playlist revision, so the player cannot replay bytes from before the seek.
- **Playback diagnostics no longer claim tone-mapping that did not happen.** HDR sessions report tone-mapping only when ffmpeg actually emits a usable HDR-to-SDR filter.
- **Transcoding uses the selected video track.** Files with multiple video streams now play the track the playback decision chose instead of always the first one.
- **Hardware-encoding failures cannot exceed the software-transcode limit.** Concurrent fallbacks reserve capacity like any other software stream and stop cleanly when the limit is reached.
- **Update checks survive GitHub's anonymous API limit.** A configured `GITHUB_TOKEN` raises the request budget, a rate-limited check waits for GitHub's reset instead of retrying every 15 minutes, and the last known release survives a restart, so the update page does not go blank.
- **A server update no longer starts when the release has no archive for the platform.** The missing archive is reported before a job or history row is created, and a stream-blocked install no longer spends a release API request.
- **The update page no longer reports "up to date" when the check failed**, and a forced check that GitHub refused is reported as a failure instead of a success.
- **Refused update installs no longer lock an admin out.** The per-window install budget is raised so a stream-blocked or missing-archive attempt leaves room to retry after fixing the cause.
- **Missing playback artifacts no longer log at error level.** A client holding a sprite URL from a replaced trickplay generation gets a normal 404.
- **Intentional stream stops no longer log as warnings.**
- **A trickplay job that runs out of restarts during a shutdown or rescue shows up as a failed run.** The worker's last run now reads "failed" instead of keeping the previous result, and administrators are no longer notified twice when the job had already been closed.
- **Search lists the closest title first.** Searching for `dom` now puts `Dom` and titles that start with it above longer words that share the prefix, such as `Domino`.
- **An unknown search result type is a validation error, not a server error.** `GET /v1/search?types=…` now answers with `validation.invalid_search_type` and the offending value instead of a generic 500.
- **Similar titles for an unknown id return 404.** The endpoint now matches the rest of the title surface instead of answering with an empty page.
- **Banned accounts lose access immediately.** A still-valid session cookie no longer keeps a banned user signed in until the session expires.
- **Cross-site WebSocket handshakes are refused.** Realtime sockets now check the browser origin and cross-site fetch header, while native apps and their own origins still connect.
- **Revoked sessions stop working on the next request.** Revoking one session now clears the cached verification instead of letting it answer for a few more seconds.
- **Banning, unbanning or changing a user's role ends their existing sessions**, so old cookies and open sockets no longer carry the previous permissions.
- **A session revoked while a request is in flight cannot return from cache afterwards.** Invalidating the cache now discards in-flight lookups too, so an old verification cannot be stored after a ban or revoke.
- **Realtime sockets only accept origins for this host or its website/API sibling**, rather than any local-network domain. Native apps and explicitly configured origins still connect.
- **API keys with a foreign Origin are refused.** Server-to-server callers that omit Origin keep working.
- **Clients are told when their session is revoked.** Every revocation path notifies the affected sockets before closing them, so open pages clear their cached session instead of waiting for a reload.
- **Plugins that need a newer server no longer load at boot.** The `minServerVersion` floor is checked on every load, not only during catalog install and dry run, and a refused plugin reports `plugin.server_too_old`.
- **A database from a newer server is no longer migrated over.** Startup and `db:migrate` refuse schemas carrying unknown migration tags with `database.schema_newer`; `db:check` reports the same condition instead of only looking at integrity.
- **Pending migrations start from a backup.** Before schema changes are applied, a snapshot with its backup manifest is written to the backups folder; a failed snapshot stops the migration instead of leaving an unprotected upgrade.
- **Resuming never starts in the end credits.** A saved position at or past the completion threshold now counts as finished, so playback restarts from zero and shows the next episode instead of replaying the credits.
- **Switching profiles cannot serve the previous profile's cached progress.** Profile-scoped responses are keyed by the resolved profile as well as the session, so the new profile gets its own saved positions.
- **A series' saved audio and subtitle languages win over the profile default.** A language chosen for a title now carries to its next episodes even when the profile sets a different language; clearing the saved choice restores the profile language.
- **A library can be renamed while one of its disks is unmounted.** Unchanged roots are no longer existence-checked on update, so an offline mount does not block editing the name or type; newly added or changed roots are still checked.
- **Long playback refreshes the session hourly.** Better Auth now extends an active session every hour instead of once a day, so a long viewing session cannot expire mid-play.
- **Large compressed responses keep their status and body.** A `201 Created` or `202 Accepted` payload above the compression threshold is sent with the status the handler chose and its real body, instead of a `200` response wrapping the code and the payload. A cached route that returns an explicit status no longer stores the status wrapper.
- **Concurrent requests only share a response when they can read the same one.** Two requests with different `Accept-Encoding`, `If-None-Match`, `Range` or `If-Range` headers now run separately, so a client that asked for an uncompressed body cannot receive a compressed one and a request without a validator cannot receive a body-less `304`.
- **Creating a library, title, profile, rating or subtitle answers `201 Created`.** These five endpoints now return the status the published contract declares instead of `200`.
- **Rebuilt responses keep every `Vary` field.** Compressed and cached responses list `Origin` alongside `Accept-Encoding` (and `Cookie` for private cached responses), so a shared cache cannot replay a response with the wrong CORS origin.
- **Public cached responses are served to anonymous callers.** A public cached route now answers an anonymous repeat request from the cache instead of running the handler every time; a revoked or expired credential on a private cached route still reads through to the auth check.
- **Merged duplicate titles keep every provider link, external id and provider rating.** When ingestion finds that a title already exists under another provider and merges the two, the surviving title now keeps the other row's provider links, external ids, provider ratings and each profile's audio/subtitle choices. Where both rows carry the same key, the surviving title keeps its value.
- **Preference changes made at the same time no longer overwrite each other.** Two requests that change different series policies, subtitle delays or other per-profile JSON preferences now both persist instead of one replacing the other with a map read before the first write.
- **Watched-history and audit retention delete old rows in bounded batches.** A large first prune now removes its rows in small statements and yields between them instead of holding the database writer for the whole deletion.
- **A title with progress on several files notifies each viewer once.** The viewer lookup behind title notifications now returns one row per profile instead of one per file.
- **Download pins and profile session locks are part of the relation graph.** A download exposes its pin and a pin its download, and a sign-in session lock exposes its session and profile and can be listed from either side.
- **Date-only catalog and history bounds include the final day.** `addedTo`, `lastWatchedTo` and watched-history `watchedAtTo` given as `YYYY-MM-DD` now cover the whole final UTC day instead of stopping at midnight, while a full timestamp keeps its exact value; an unparsable bound is rejected with `validation.invalid_date` instead of being ignored.
- **Case-insensitive NFO lookup opens the file that exists.** With the setting enabled, a `MOVIE.NFO` or `SHOW.NFO` document is resolved to its real on-disk name, so the sidecar is read instead of silently ignored on case-sensitive filesystems.
- **Removal checks stop after storage goes unavailable.** Once one candidate cannot be stat'ed, the scan no longer probes the remaining files, so a dead submount costs one timeout instead of one per candidate while removals stay skipped as before.
- **Optimized images keep working after a cache purge or eviction.** Removing optimized copies now also drops the cached response descriptors, so the next request rebuilds the variant instead of serving a deleted file as a broken poster.
- **Trickplay previews left by an older database can be recovered.** `admin:trickplay-storage recover --from-backup=<path>` maps the previews written before previews were keyed by the video path to the current files, copies them into the current layout, rewrites the cue links to the current media file and writes the adoption manifest without running ffmpeg. A directory whose old media file is missing, renamed or already has a destination is reported instead of guessed or overwritten, and without a backup every directory is listed as unmapped.
- **A deleted library leaves no sidecar subtitle cache behind.** The extracted WebVTT folder next to the videos, including its adoption manifest, is removed once no media file remains in that folder. `admin:subtitle-cache orphans` lists orphaned renditions from both storage modes and removes them only with `--confirm`.

#### Query, pagination & catalog

- **Conflicting pagination modes are refused** — a cursor combined with a page beyond the first is rejected instead of being silently ignored, while a cursor with the first page remains valid.
- **Rating-limited profiles page large lists again** — a restricted profile with more than 10,500 watchlist or history rows no longer answers `400 validation.pagination_offset_exceeded`. The rating ceiling is applied in SQL for the watchlist, history, universal search and upcoming calendar, so totals and pages count only allowed titles and each request reads one page instead of the whole collection.
- **Profile-scoped filters need a profile** — catalog filters such as watched status, personal rating, watchlist and last-watched dates are refused with a validation error when no profile is selected, instead of returning an unfiltered catalog.
- **Expensive catalog reads are rate-limited** — filter-option and facet requests have a dedicated per-route budget and report when to retry instead of running without limit.
- **Resolution buckets agree with filter options** — resolution filters use the same buckets as the catalog options, and changing a library refreshes the cached options.

#### History & playback

- **Date-only history bounds include the whole day** — a history range given as dates no longer cuts off at the start of the end day.
- **Manual viewing entries are idempotent** — adding the same viewing again on the same UTC day leaves one history row and one audit entry, while a rewatch on a later day is recorded separately.

#### Security & data safety

- **Sidecar moves cannot escape the library** — moving an orphan sidecar resolves symlinks against the active library roots and refuses a target outside them.
- **Error responses carry the same security headers as successful ones.** A 400, 404 or 500 now includes the content-security, frame, referrer, permissions and HSTS policy instead of omitting them because the error path bypasses the success hook.
- **Mixed-case NFO sidecars are found again on Windows and macOS.** The directory cache folds names there while keeping exact matching on Linux, and a transient `readdir` failure is no longer cached as an empty directory.
- **The OpenAPI document can no longer be cached empty.** A spec request that arrived while routes were still registering is no longer memoized as `{}` for the rest of the process.
- **A deleted web asset no longer answers with a broken body.** After a web build is replaced in place, a request for a removed asset gets the app shell or a clean 404 instead of a 200 whose body aborts mid-stream, and repeated misses are briefly cached instead of costing a disk stat each time.
- **A plugin UI directory is no longer served as a file.** Requesting a directory under a plugin's UI root falls back to its SPA entry or answers 404 instead of returning a 200 with an aborted body, and repeated missing asset requests are briefly cached.
- **A rate-limit bucket can no longer be pushed out by invalid parameter values.** Parameter values that are not bounded safe identifiers share one bucket, and a full limiter keeps live login and two-factor counters by sending new keys through a shared overflow bucket instead of evicting a live counter.
- **Encoding negotiation honors explicit refusals and case-insensitive content types.** `gzip;q=0` is no longer overridden by `*`, wildcard-only clients receive a compressed response, and HLS playlists stay compressible despite the configured MIME type's mixed case.
- **Conditional requests compare weak validators in both directions.** `If-None-Match` with a strong validator matches a weak ETag and vice versa, and `If-None-Match` takes precedence over `If-Modified-Since` as RFC 9110 requires.
- **A bare source run stores its data in `./data` again.** An unset `ROOT_DIR` defaulted to `../data`, so `bun dev` created the database, images and logs in the parent of the repository instead of the documented `./data`; release installs were unaffected because the launcher sets `ROOT_DIR` explicitly.
- **A timed-out worker job cannot start a second time during its final write.** A forced slot release wakes the poller before the job row is marked failed; the job now stays excluded from recovery until that write lands, so a hanging handler is never re-claimed in parallel.
- **A scheduled run that loses a dedupe race leaves no empty operation.** The scheduler now removes the operation it created when the job attached to an already queued run, matching manual and queue enqueues.
- **Shutdown lets every stop step run before the last-resort exit.** The global deadline is derived from the step budgets plus the final log flush and a margin, instead of a fixed 30 seconds that expired before FFmpeg, plugins and the database could close.
- **Boot uses the backup, transcode and cache folders configured in the settings.** Only the database directory is created before the settings load; the migration snapshot and the startup cleanup now use the stored paths instead of their defaults.
- **A plugin's declared outbound hosts enforce their scheme and port.** A manifest entry such as `https://api.example.com` or `api.example.com:8443` now matches that host, and its written scheme or port must match the request; an entry that names neither still allows any HTTP(S) scheme and port.
- **A plugin result that references itself no longer overflows the stack.** Hook, operation and metadata-write candidates are frozen once per object, so a cyclic replacement is processed instead of failing the core call.
- **Daily and weekly worker triggers reject times that do not exist.** `24:00`, `12:60` and similar values are refused with `worker.schedule_time_invalid` instead of being stored and firing at a normalized time.
- **Administrators can issue registration invites.** A single-use invite created with `POST /v1/admin/registration-invites` lets one account register while the server's registration mode is `invite`.

### Performance

- **Movies list pages walk an index instead of scanning and sorting.** The repository query for the movies list now uses the `(created_at, id)` index; at 50,000 rows its p50 went **7.14 ms → 0.10 ms** (~71×). These are query-level measurements of the repository query, not end-to-end response times.

- **Runtime and cast-order catalog sorts read a maintained column.** Titles store `runtime_seconds` (longest file) and `cast_order` (smallest cast position, with the `9999` sentinel), kept current by the media-file and credit writers and backfilled at boot. The two public sorts move from a full `metadata` scan plus a correlated probe and a temp B-tree to an index walk on `(runtime_seconds, id)` and `(cast_order, id)`; the typed browse uses the matching `(type, …)` composites. The query-plan audit at 2,000 rows reports **temp-b-tree + full scan → index**, with the unaccepted flags unchanged.

- **Realtime events stop carrying their payload twice** — sockets that opt in with `?compact=1` receive `{version,type,seq,timestamp,data}` while replay builds the legacy aliases only for sockets that did not opt in. A small notification goes **357 → 202 B** on the wire (‑43%), a 2 KB notification **4,371 → 2,209 B** (‑50%); 100k serializations drop **57 → 31 ms** and **133 → 54 ms**, and a 300-event replay window drops **105.6 → 59.7 KB** and **1.28 → 0.65 MB**. Clients that do not opt in keep the existing shape.

- **Cold recommendation census avoids two crew temp B-trees** — role weights read the existing covering crew index in job order and count titles in memory, and credit document frequency counts distinct titles in one grouped pass. Kept weights and per-person counts are unchanged; on the 819 MB catalog the cold census p50 went **~525 → 340 ms**, role weights **248 → 165 ms** and credit document frequency **146 → 40 ms**, with both `GROUP BY` temp B-trees removed.
- **Keyword×genre concentration counts pairs in memory** — streaming both junctions replaces the SQL join's 59k-row `GROUP BY` temp B-tree with two single scans and in-memory counts, keeping the same per-keyword genre counts. The keyword×genre pass goes **70 → 33 ms** and cold census p50 **348 → 293 ms** on the 819 MB catalog.
- **Stream facets skip the redundant presence filter** — every stream row already joins a media file, so the denormalized presence predicate cannot exclude one; the facet now counts distinct file titles. Audio language **17.8 → 15.9 ms**, subtitle **13.6 → 11.6 ms**, resolution **10.0 → 9.2 ms**, with exact bucket/count parity.
- **Media metadata endpoints stop double-reading** — markers, chapters and artifacts use the rows they already fetched as the existence proof, adding the 404 lookup only for an empty result: **2 → 1 statements** on the populated path. Admin diagnostics reuses the log tail it already read (**2 → 1**), and upcoming date filters now bound the release-date index instead of applying `substr` to every row.
- **Small hosts keep more headroom** — provider result caches scale to **14 MiB at 2 GB / 56 MiB at 8 GB** (was 25/100 MB by count only), and the image-variant cache drops from a fixed 96 MiB to **24 MiB at 2 GB**. Catalog writes now invalidate the admin stats snapshot through a cycle-free hook.
- **FTS optimize runs only when it can merge** — the three `optimize` statements are gated on at least three index segments (the real 819 MB catalog has one per index, so startup/cleanup issues **0** instead of three no-op statements); the admin optimize route keeps an explicit force path.
- **Admin worker history pages seek by `(created_at, id)`** — the composite index replaces the bare `created_at` index, removing the last-term temp B-tree from the newest-first job list: raw page SQL **1.19 → 0.014 ms** on the 27k-job catalog.
- **Built web assets ship precompressed** — clients that accept brotli get the Vite sidecar: the main stylesheet goes **292,185 → 30,279 B** and the main script **179,223 → 46,186 B** on the wire, with gzip as the fallback. Range requests keep using the original bytes, and conditional requests validate the negotiated encoding.

- **Faster Discover cold start** — a 50,000-title catalog with cold caches now serves **6.1 → 8.1 req/s** at c=1, with p50 **165.7 → 124.44 ms** and p95 **172.42 → 130.63 ms**.
- **Random discovery seeks instead of scanning** — `GET /v1/discover/random` picks a random indexed rowid and checks the same playable/watched/genre/library filters on that one row, falling back to the full scan only when the bounded probes miss; on the 819 MB live catalog the p50 went **20.2 → 1.1 ms** by default, **39.7 → 1.0 ms** with `unwatched=true`, **213.1 → 0.8 ms** for episodes, **15.3 → 0.5 ms** for a genre and **13.2 → 0.8 ms** for a library.
- **Universal search stops scanning people and decorating every hit** — prefix GLOBs use the indexed columns, poster/role subqueries run only for the returned page, and an empty first page skips the second count. On the real catalog: `star` **121.7 → 4.2 ms**, `star&types=movie` **3.8 → 0.44 ms`, typo `str` **241.6 → 46.6 ms**, and a no-match query **618.7 → 2.2 ms**, with the same ids and totals.
- **Similar titles read one trait statement instead of three** — the title/existence/shared-trait read is one statement, and crew rows are filtered in SQL to the weighted jobs: **3 → 1 statement**, **1,099 → 108 trait rows**, and the live `/similar` p50 **41.6 → 2.3 ms** with the ranked ids unchanged (the website's card projection is 19.7 KB).
- **Admin integrity and aggregate reads stop rescanning** — `database/integrity` caches one `quick_check` for a minute with stale-while-revalidate (**~5.2 s cold → 0.7 ms cached**), artifact stats use a 10 s cache, filtered worker totals reuse the count cache, and dashboard/dashboard-view share the existing aggregate snapshot.
- **Request logging encodes one line and keys once** — the access logger builds a single shared `Buffer` for both sinks instead of letting each stream re-encode it, skips record building entirely below info level, and memoizes the identity key per request; a focused c=10 run showed **+27% health**, **+13% catalog browse**, **+7% movie detail** and **+8% mixed** throughput (indicative, host was shared).
- **Indexed 1.4.0 queries** — new indexes back the catalog, media-file and history filters and sorts, so the exposed filters resolve through index lookups instead of scanning the table.
- **Catalog filters and local title lookups stop sorting and scanning.** The untyped poster and added-date filters and the typed added-date filter keep the default title order on one index, and the scanner's title/original-title identity arms and file-path lookup are two indexed seeks instead of a type scan and a full table scan. The unaccepted query-plan flags go **3 → 0** (the upcoming calendar's cross-source sort remains an accepted structural case).
- **History, notifications, downloads and the calendar seek their order keys.** Watched-history pages order `(watched_at, id)` in one direction, the recently-added catalog sort walks `(latest_media_created_at, id)`, unread notifications keep `(user, read_at, created_at)`, profile downloads keep `(profile, created_at, id)`, playback-event pages and retention carry `id`, and the upcoming calendar seeks `episodes.air_date`. At 5,000 rows the watched-history page p50 goes **0.41 → 0.35–0.39 ms** across repository-benchmark runs.
- **Secondary entity sorts and rare catalog filters walk indexes instead of scanning.** People, episode, season, movie, genre, keyword and company `createdAt`/`updatedAt` sorts (plus episode title/air date and season name/air date/status) now carry the `id` tiebreaker in the same composite, `status` and `originCountry` filter pages seek `(status, title, id)` / `(origin_country, title, id)`, and the rare media-file `isDefault=1` / `isEnabled=0` filters use partial `(created_at, id)` indexes. At 2,000 rows the query-plan audit reports **5/76 flags before (all accepted) → 7/99 after (all accepted)**; the two new accepted cases are the collection page's computed-total sort, which a window function forces to materialise, so no index was added for it.
- **Cheaper backup listings** — manifest verification results are reused when backups are listed, so a listing no longer rechecks every backup file.
- **Metrics no longer hash every backup** — a scrape reads only the newest backup's manifest and size, so a cold `/metrics` no longer spends seconds checksumming retained files; state-changing paths still verify in full.
- **SQLite uses the host it runs on** — the database now uses four sort/index worker threads (two on low-RAM hosts) and maps the file up to an eighth of RAM (64 MiB floor, 2 GiB cap). On the 819 MB production copy, the one-pass role-weight query went **255 → 158 ms** at four threads and cold deep title pages **2.1–3.1 → 0.7–0.8 ms**.
- **Recommendation feature census needs one crew scan** — role weights are computed from a single grouped pass instead of two metadata joins, with identical kept weights: **429 → 255 ms** at the same thread setting.
- **Recommendation census survives restarts** — a versioned, dirty-aware snapshot in the cache directory is loaded on the first Discover build: **33 ms instead of a 660 ms cold rebuild**, with a 32 MiB read cap and the dirty marker written once per write burst.
- **Watched-status catalog filters are 100× faster** — a correlated `EXISTS` was replaced by a non-correlated semi-join: page **8.0 → 0.09 ms** (88×), COUNT **8.2 → 0.074 ms** (111×).
- **Six duplicate indexes removed** — six prefix-redundant B-trees no longer consume writes and about 16 MB of hot index data; all query plans stayed the same.
- **NFO discovery stops stat-storming a directory** — one cached `readdir` replaces up to 13 sequential stats per video: **209 → 2.4 ms per 1,000 lookups** (89×).
- **No-op image resizes skip the encoder** — a WebP already at or above the requested width is served as-is instead of re-encoded (~227 ms saved per request) and no longer creates a second variant. Very slow cores use WebP effort 2, and the disk variant cap now scales with RAM between 1,000 and 20,000 entries.
- **Small responses compress on the fast path** — `Bun.gzipSync` and wrapped `Bun.deflateSync` replace zlib thread-pool calls for bodies up to 128 KB, and small JSON prefers gzip over brotli: 82 KB gzip **0.080 → 0.058 ms**.
- **Fewer background jobs and probes** — the weekly media audit is one report job instead of **18,415 per-file jobs**, keyframe seeking probes every 8 s instead of 2 s (**~4× fewer ffprobe spawns**, ~28 ms each), and copy-only streams no longer pass `-threads`. Idle worker, watcher and session-reaper sweeps skip their scans when nothing is active.
- **Public probes skip session work** — health, setup-status and capability GETs no longer verify a session, and readiness probes reuse a 1 s result instead of pinging the database: about **13 µs** less per probe.
- **Zstandard responses** — clients that advertise `zstd` now get it: 61 KB JSON compresses in **0.139 → 0.020 ms** versus brotli (7×), 617 KB in **0.869 → 0.174 ms** (5×), and the body is ~57% smaller than gzip. Browsers without zstd keep brotli or gzip.
- **Universal search runs its union once** — the count is folded into the page statement (**2 → 1 statement** on a broad query with 50,622 union rows); case-variant prefix candidates use one OR-GLOB statement instead of **3–4**, and the search term is normalized once instead of once per candidate (**40 → 1** on `sta`, up to **399** removed on a 400-candidate fuzzy pass).
- **Provider matching scores each candidate once** — a six-variant search does **420 → 120** `scoreCandidate` calls (3.5× fewer, 21.5 → 13.8 ms), and `bigramDice` no longer clears its whole hash table per comparison (**28.2 → 8.4 ms** over 40,000 comparisons).
- **One changed file no longer rescans its library** — a watcher event refreshes just the reported paths: **13,396 stats + 13,396 ffprobe spawns + a full DB diff → ~3 stats, one path query and one job** (>99.9% fewer operations). Directory/rename/overflow events still fall back to a full scan.
- **Sidecar reads scale with directories, not episodes** — one cached `readdir` per directory replaces **500 → 1** listings in a season test, series/season NFOs are parsed **12 → 1** time, and subtitle discovery no longer re-stats **500 → 0** candidates.
- **Trickplay extracts five preview frames per ffmpeg process** — the existing catalog drops from **1,914,878 frame spawns to ~383k** (5×), and a failed frame copies one pre-rendered placeholder per generation instead of spawning one placeholder per failure.
- **Unchanged media files skip the technical refresh entirely** — a full refresh-all on an unchanged library now performs **18,415 stats and 0 ffprobe spawns, 0 technical writes and 0 follow-up events**, instead of 18,415 of each.
- **Embedded subtitle tracks extract in one pass** — a three-track file goes **3 → 1** ffmpeg spawn (28,765 → 14,244 passes for the sampled catalog); re-encoded downloads now respect the derived `-threads` budget while copy downloads stay untouched.
- **Direct streams stop paying transcode machinery** — `-stats` and per-line progress work are omitted for copy-only remuxes, the FFmpeg log directory is created once per day instead of per session, playlist cushion polls drop **20 → 8**, a fresh session does one `mkdir` instead of stat+delete+mkdir, and 10 rapid progress callbacks allocate **10 → 2** detached promises.
- **Image replacement writes 5 statements instead of 7–8** — the image upsert, owner slot and stale-row cleanup are each one statement, and the poster flag is rewritten only when it can change; a full 204k-image refresh avoids roughly 30–40% of its statements.
- **Keyword and series-progress batches** — a 30-tag replace goes **61 → 3–4** statements, and moving 200 episodes of progress/history goes **400 → 2** chunked `CASE` updates.
- **Cache budgets follow installed RAM** — keyframes, recommendation vectors, ffprobe results, subtitles, Discover snapshots, similar ids and response bodies now have byte caps; the seven largest caches drop from **~939 MB to ~80 MiB on a 2 GB host**, and the aggregate worst case from **~1.22 GB to ~158 MiB**. Hit-rate-critical caches keep their size.
- **Cold preference reads are coalesced** — three concurrent preference getters issue **3 → 1** SELECT, the smart-play batch goes **4 → 2** statements, and a cold details view drops from 9 to 7 (a non-terminal heartbeat also stops evicting unrelated browse/search bodies).
- **Boot and maintenance stop rewriting no-op data** — the three denormalized backfills issue **3 → 0 UPDATEs** on a clean boot, the first-boot `ANALYZE` is bounded by `analysis_limit`, and media-stats deltas no longer re-check the summary row per write.
- **Collections, settings and OpenAPI** — collection pages get their total from the page statement (**4 → 3 cold statements**), cold `system_settings.getAll` does **2 → 1** SELECT, and the 936 KB OpenAPI document is served from one serialization: **8–10.8 ms → 0.49 ms warm**, **0.05 ms / 0 bytes** on a matching ETag.
- **Title and sortTitle deep pages seek instead of scanning** — both sorts now have opaque keyset cursors and use a row-value index seek; `findPage` page 205 goes **0.78 → 0.41 ms** (2×) in-process, and the cold audit measured **52 → 8.6 ms** (6×) at the same depth.
- **Playback progress writes drop to two per minute** — 10 s heartbeats coalesce into one persist per 30 s per session while every progress frame still reaches the UI, and pause, seek, completion, session end and shutdown flush immediately: **6 → 2 writes/min per stream**, or **600 → 200/min at 100 streams**.
- **Offline catalog rebuild is one transaction** — the rebuild's roughly **46,000 single-row autocommit writes become one `BEGIN`/`COMMIT`**, and the per-episode existence lookup is replaced by an in-memory set (**~12,800 → 0 SELECTs** on the production catalog). A failed import rolls the temporary database back and leaves the target untouched.
- **Realtime replay is bounded** — a slow socket holds at most **2,000 frames / 8 MiB** during a resync and is told to refetch instead of growing without limit, and admin system events use the role resolved at the handshake instead of **one user lookup per event**.
- **Administrator notifications fan out in one pass** — five admins receive one notification with **5 → 1 INSERT and 5 → 1 response-cache flush**; a 240-event storm issues **240 INSERTs and 240 flushes instead of 1,200 of each** while storing the same 1,200 rows.
- **Worker completions and claims batch by operation** — a 100-job drain opens **100 → 4 terminal transactions**, a 32-job batch folds the schedule row from **32 → 1 savepoint per worker**, and a 100-job poll claims every row with **101 → 2 UPDATE statements**. Job statuses, results, counters and cancellation order stay identical.
- **Discover and details views ship only what the client reads** — Discover accepts `fields` and `sections`, and the details view accepts `fields` and `include`. On the real catalog the website's projections take a 12-item Discover feed from **186,739 → 70,949 B** (−62%), a movie details view from **64,246 → 22,118 B** (−66%) and a series details view from **34,776 → 28,051 B** (−19%); a details request for only `seasons` runs **8 → 4 statements**.
- **First scans write shared sidecar artwork once** — a 100-episode season issues **400 → 103 artwork attempts** and **800 → 206 file stats**, while every episode thumb is still written; unchanged files write nothing.
- **Realtime replay and count caches are byte-bounded** — the replay buffer is capped at **8 MiB** instead of up to ~1 GiB of duplicated large frames, count caches use **2 MiB / 250 entries on a 2 GB host** (RAM-scaled), and inactive Discover snapshots are swept after six hours.
- **Unchanged FFmpeg binaries keep their FFprobe cache** — an admin capability refresh only clears cached probes when the version, encoders, hwaccels, filters or effective accelerator changed.
- **Mixed HTTP throughput rises 18%** — wave 1 to 1.4.0 at concurrency 10: **10,615 → 12,555 req/s** on mixed traffic, **15,479 → 18,046 req/s** on Discover, **12,823 → 14,282 req/s** on Sharp images and **17,119 → 18,169 req/s** on Continue Watching; all 102 measured scenario/concurrency rows completed with 100% success.
- **Materialised metadata counters** — the admin metadata read drops from **4.1 ms → 0.011 ms** at 50,000 titles. A metadata write adds about **0.05 ms**, and a full rebuild takes **8–9 ms**.
- **Discover stops rebuilding on the request path** — at 50,000 titles with `--no-cache --no-dedup`, p50 at c=1 is **4.62 ms** and c=10 throughput is **194 req/s**. The warm path is **0.10 ms / 16,863 req/s**; a full build runs 17 statements in **74.8 ms** in the background, leaving **0 request-scoped statements** on a warm request.
- **Deep offset pages fail fast above the ceiling** — at 50,000 titles and the accepted offset ceiling, throughput is **499 req/s at c=1** and **523 req/s at c=10** (p95 **34.6 ms**). A rejected offset returns 400 in **1.35 ms**.
- **Cleanup and storage probes stay bounded** — notification and update-history retention is pruned in daily chunks, degraded storage roots fail fast instead of accumulating threadpool work, and artifact cleanup deletes in bounded pages instead of building one large plan.

### Additional measurements

- **Retention prune** — deleting 100,000 old notifications takes **805.6 ms** across **200** DELETE batches of 500, at a peak RSS of **150.8 MiB**; the 10 most recent rows remain.
- **Chunked artifact cleanup** — deleting 10,000 artifact keys across 20 pages of 500 takes **84.2 ms**, with peak RSS **86.3 MiB** that stays flat across pages.
- **Storage-health overhead** — `statWithTimeout` measures **−0.6 µs median / +0.4 µs p95** against raw `Bun.file().stat()`, within noise. `fileExists` adds **+9.2 µs median** over raw `exists()` because it makes one bounded stat to distinguish a missing file from degraded storage.
- **Memory under load** — peak RSS is **628.8–871.0 MB** across the read and write phases, with end RSS below peak and no monotonic growth in the completed task. The leak-trend task did not run because of a pre-existing playlist-sampling harness bug, so no leak-trend result was recorded either way.
