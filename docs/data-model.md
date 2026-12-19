# Data model and migrations (1.5.0)

The schema lives in `src/integrations/drizzle-orm/schemas/`, the relation graph in
`relations.schema.ts`, and migrations in `migrations/`. This guide maps the core entities, the
1.4.0 denormalizations, write ownership and the migration rules. `architecture.md` covers layers;
`release-1.4.0.md` covers backup/restore and the release gate.

## Core entities

### Title (`metadata`)

A title is the catalog record: `id`, `stableKey`, `type` (`movie` | `tv_show`), `title`,
`sortTitle` (admin override; falls back to `title`), `releaseDate`, provider/popularity fields and
timestamps. Movies and shows have detail tables (`movies`, `seasons`, `episodes`) and a wide graph
of provider-backed junction tables — collections, companies, genres, keywords, people
(cast/crew), images, ratings and external ids. `stableKey` and provider junctions keep a title
identity stable across refreshes.

### Library and media file

`libraries` is a movies/TV-shows container with a metadata storage mode and optional language
override; `library_paths` are its active roots. A `media_files` row is one physical file: library,
path/name, technical summary (duration, size, bitrate, video/audio stream children) and flags such
as `isEnabled`/`isDefault`. It points to `metadata`, and to exactly one of `movie_id` or
`episode_id` (check constraint). A file may be shared across libraries through its metadata record;
deleting a media file never cascades into the shared metadata graph. Multi-episode files own one
row per covered episode, which is why path uniqueness is split into unlinked and per-episode
indexes.

### Viewing, rating, collection, watchlist

All of these are **per profile**, keyed to the viewer's identity rather than the account:

| Table                                  | Grain                   | Purpose                                                                                                                       |
| -------------------------------------- | ----------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| `playback_progress`                    | profile × media file    | Position, duration, `completed`, selected streams, `dismissedAt` (Continue Watching removal; later playback brings it back).  |
| `watched_history`                      | profile × viewing event | `mediaFileId`, `profileId`, `watchedAt`, `isFullWatch`, `isManual`, optional `durationWatched`; keyset-paginated for history. |
| `watchlist`                            | profile × metadata      | Link table for the viewer's list; queried server-side for filters and sorts.                                                  |
| `user_ratings`                         | profile × metadata      | Viewer's rating (`0–2`) with a value check; separate from provider ratings.                                                   |
| `collections` / `metadata_collections` | named, ordered set      | `sortMode` and per-title `sortOrder`; provider external ids live in `collection_providers`.                                   |

`watched_history` stores one row per playback completion, and playback on the same day may add
another row. Manual entries are the exception: the partial unique index
`history_profile_media_day_manual_uidx` on
`(profile_id, media_file_id, date(watched_at, 'unixepoch')) WHERE is_manual = 1` makes a repeated
manual entry on the same UTC day idempotent. The insert ignores the conflict and resolves it to the
existing manual row, so concurrent identical `POST /v1/metadata/:id/history` requests both answer
`200` (`{ success: true }`) with a single stored row and a single audit entry. `playCount` on
`GET /v1/metadata/:id/history` is the number of recorded viewing rows in the requested range,
including repeat playback, while a duplicate manual entry does not add a row.

`metadata_ratings` is different: it stores provider ratings (value, max, votes, source) for a
title and feeds the denormalized summary below. Client DTOs expose the derived facts as `userState`
(`inWatchlist`, `rating`, `isWatched`, `progress`) — see `server-capabilities.md`.

### Playlists (`playlists`, `playlist_items`)

Playlists belong to one profile: `playlists.profile_id` cascades on profile delete, and `playlist_items.playlist_id` cascades on playlist delete. Deleting a playlist removes only its items; the titles they referred to stay in the library. `playlist_items.metadata_id` is deliberately not a foreign key, so a title that leaves the library stays in its playlist as `unavailable` instead of disappearing. Positions are unique per playlist (`playlist_items_playlist_position_unique`) and may have gaps after a removal. A reorder writes in two steps, so the unique index holds at every step. Titles that a profile's rating ceiling hides are left out of the list and only counted. The limits (100 playlists per profile, 500 items per playlist) are enforced by the service, not by the schema.

### Push devices (`push_devices`)

One row per phone registered for push notifications. `token` (the Expo push token) is unique on the server: registering it again updates the row, and a token already registered by another account is refused — the device is never moved to another account. `user_id` cascades on account delete. `profile_id` is optional and is set to NULL when the profile is deleted; it selects the profile-scoped notifications the phone receives, and NULL means account-level notifications only. `session_id` is the sign-in session that registered the device (`session.id`, deleted with `ON DELETE CASCADE`): registering binds the device to the current session, and re-registering the token moves it to that session. Signing out of one session or revoking it (including an administrator ending one session) removes only that session's device; revoking the other sessions removes their devices and legacy rows with `session_id IS NULL` while keeping the caller's device; a password change or a user-wide session revocation (for example a ban or account deletion) removes every device of the account. A deleted session therefore cascades to its device; legacy `NULL` devices stay until re-registered, removed by a user-wide/revoke-other cleanup, or swept by the daily job. `failure_count` and `last_failure_at` count the `InvalidCredentials` errors Expo reports for the device; the device is removed at the fifth. The token is never returned by the API. Registration and delivery stay off until `notifications.pushEnabled` is turned on. `last_seen_at` is set on every registration. The daily `clean-up-database` worker removes devices whose account has no live session or whose `last_seen_at` is older than `PUSH_DEVICE_STALE_DAYS` (90).

Writes live in `playlists.repository.ts`, `playlist-items.repository.ts` and `push-devices.repository.ts`, following the ownership rule below.

## Denormalizations

1.4.0 stores five cheap summaries on `metadata` so list routes avoid per-row `EXISTS`/`MAX`
probes. Every summary has **one definition** shared by the live writer, the boot backfill and the
drift check:

| Column                                          | Derived from                                                                                                                                                   | Maintained by                                                                         |
| ----------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| `has_poster` (boolean, not null, default false) | Existence of a `metadata_images` row of type `poster`.                                                                                                         | `poster-presence.writer.ts` after image writes.                                       |
| `rating_value` (real, nullable)                 | Canonical provider rating normalized to 0–10, rounded to two decimals: most votes wins; ties break by source, raw value and max value. `NULL` = no usable row. | `rating-value.writer.ts` after rating writes.                                         |
| `latest_media_created_at` (timestamp, nullable) | `MAX(media_files.created_at)` for the title.                                                                                                                   | `media-presence.writer.ts` after media-file writes/removals/reassignments.            |
| `runtime_seconds` (integer, nullable)           | `MAX(media_files.duration)` in seconds across the title's files; `NULL` when no linked file has a duration.                                                    | `runtime-seconds.writer.ts` after media-file writes/removals/reassignments/re-probes. |
| `cast_order` (integer, not null, default 9999)  | `MIN(metadata_cast.sort_order)` with a negative minimum mapped to the `9999` sentinel; `9999` when the title has no cast.                                      | `cast-order.writer.ts` after credit syncs, removals and merges.                       |

Writers accept an optional `DatabaseTransaction` so the summary is refreshed in the same
transaction as the source write. `src/index.ts` runs the idempotent backfills at boot, in order,
before media stats are built (`// awaits: sequential`). `bun run db:check` reports any disagreement
in `hasPoster`, `ratingValue`, `runtimeSeconds` or `castOrder`; matching composite indexes
(`metadata_has_poster_type_title_id_idx`, `metadata_rating_value_id_idx`,
`metadata_latest_media_id_type_idx`, `metadata_runtime_seconds_id_idx`, `metadata_cast_order_id_idx`, …)
keep the corresponding filters and sorts off a temp B-tree. Never hand-update these columns and
never add a second definition of their derivation.

## Scan counters

A scan reports two distinct sets of counters in `library-scan.worker.ts`; a difference between
them is by design, not drift:

| Where                            | Field              | Meaning                                                                                                                                                                      |
| -------------------------------- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Persisted on `worker_operations` | `analyzedFiles`    | Files the scanner probed/discovered, set to `totalFiles` (the discovered file paths).                                                                                        |
| Persisted on `worker_operations` | `skippedFiles`     | Discovered files that were neither changed nor failed: `analyzedFiles - changedFiles - failedFiles`, floored at 0. The enqueue phase starts from `totalFiles - failedFiles`. |
| Returned scan task result        | `summary.analyzed` | Files actually re-probed by this mode: `changed` in incremental mode, all scanned files in a full scan.                                                                      |
| Returned scan task result        | `summary.skipped`  | Unchanged file paths skipped by incremental mode; `0` in a full scan.                                                                                                        |

So an incremental scan of three discovered files with two changed ones reports
`analyzedFiles: 3` and `summary.analyzed: 2`; with two failed files the persisted
`skippedFiles` is `0` while `summary.skipped` is still `1`. The worker test pins both shapes.

## Ownership and writes

- The schema, relations and migrations live under `src/integrations/drizzle-orm/`. A table that
  references another table adds **both sides** of the relation to `relations.schema.ts` in the same
  change.
- Each entity has one repository in `src/repositories/`, with simple relation reads under
  `metadata-relations/` and shared writers (e.g. `provider-entity-sync.writer.ts`). Large
  cross-entity reads live in `*.reader.ts` and return DTOs. One repository owns writes to a table;
  the planned single-writer checker (stream D2) builds on this convention, so keep new writes in
  the owning repository.
- Check `findById`/`findByPrimaryId` overrides before deduplicating repositories: they often
  hydrate relations. A consumer's type comes from the repository return type, never from a
  hand-written interface with optional fields. A `fields` projection must list every field its
  consumer reads.
- Repositories never see HTTP concepts; the audit service flattens caller context before
  persisting it. Plugins reach data through services, never repositories (`plugin-platform.md`).
- Prefer the Drizzle query builder and schema-bound identifiers. Raw SQL is a last resort: use
  schema identifiers and document why. SQLite is synchronous — keep queries indexed, paginate with
  `findPageWithQueryMap`, chunk id lists with `mapChunked`/`forEachChunked`. No `Promise.all` inside
  a transaction (a rejected member can commit after rollback); invalidate caches only after the
  transaction commits.
- SQL table names stay stable in 1.4.0 (D-011): rename TS/API symbols with compatibility aliases,
  not physical tables.

## Migrations

- Generate with `bun run db:generate --name "1.5.0_release"` from the repository root. Never
  `db:push`; never hand-write, edit or assemble migration files.
- There is exactly **one unreleased migration folder**. Until the release is tagged, delete and
  regenerate that same folder for every further schema change. A tagged migration is frozen; the
  next schema change starts a new `<next-version>_release` folder.
- The current 1.5.0 folder (`<timestamp>_1.5.0_release`) creates `playlists`, `playlist_items` and
  `push_devices`, with their indexes, constraints and foreign keys, and adds the nullable
  `update_history.components` column (JSON text: both component versions of a combined install).
  It is the one unreleased folder until 1.5.0 is tagged.
- The frozen 1.4.0 folder (`20261202042643_1.4.0_release`) creates `catalog_metadata_stats`,
  `download_pins`, `library_delete_operations`, `media_chapters`,
  `playback_events` (with its indexes and a partial unique index on terminal events), `plugin_grants`,
  `profile_policies`, `profile_session_locks`, `registration_invites` and `scan_blocked_paths`, and rebuilds `libraries`, `library_paths`
  and `scan_findings` for their new columns. It adds `metadata.has_poster`, `metadata.rating_value`,
  `metadata.runtime_seconds` and `metadata.cast_order`, the nullable `trickplay_storage_mode`, `trickplay_auto_on_refresh`,
  `subtitle_storage_mode`, `downloads_policy`, `metadata_refresh_policy`, `recognition_strategy`,
  `artwork_policy` and the scanner overrides on `libraries` and `library_paths`, `profiles.policy_id`,
  `watched_history.is_manual`, and the `worker_operations` scan counters (`scan_phase`,
  `total_files`, `analyzed_files`, `changed_files`, `skipped_files`, `failed_files`), the partial
  unique index `history_profile_media_day_manual_uidx` on `watched_history`, plus the query
  indexes. The `has_poster`/`rating_value`/`latest_media_created_at`/`runtime_seconds`/`cast_order`
  backfills run at boot, not in the migration SQL; `playback_events` has no backfill or drift check.
- `bun run lint migrations` fails when the schema changed without a migration. `bun run db:check`
  runs `PRAGMA quick_check`, the denormalization drift checks and backup-manifest verification.
  `bun run db:migrate` applies pending migrations; `bun run db:backup` writes a consistent snapshot
  with a manifest. `bun run db:restore <backup.sqlite>` restores one from the command line when the
  server cannot start (it never opens the live database, keeps the previous file beside it and
  refuses while the server holds the data directory).
- A query-plan check belongs with any new exposed filter or sort: `bun run benchmark query-plan
  --strict` fails on a full scan or temp B-tree. See `.claude/rules/benchmarks.md`.

### Data migrations

Schema migrations change tables; data migrations copy rows between them. A release that moves
existing rows into new tables registers ordered **copy-only** steps in
`src/services/admin/database/data-migrations.registry.ts` (`DATA_MIGRATIONS`). Each step
(`data-migration.types.ts`) has a stable, immutable `id`, a batched `runBatch` that upserts one
transaction-sized slice, and a `verify` that throws unless the target matches the source (row
counts, no duplicates). The runner (`data-migration.runner.ts`) executes at boot after the schema
migrations and the restore-marker consumption, before the derived-column backfills: it skips
steps whose `system.dataMigration.<id>` marker exists in `system_settings` (the value records the
server version that completed the step), takes one manifest-backed pre-data-migration snapshot
before the first pending step, commits one transaction per batch, and writes the marker only
after `verify` passes. A failed step aborts the boot and leaves the marker unwritten, so the next
boot resumes the step through its idempotent upserts — a crash mid-step duplicates nothing. Step
ids are never edited or removed once shipped; a changed copy is a new step with a new id.

## Related documents

- `architecture.md` — data ownership, dependency rules and "where to add a change".
- `query-contract.md` — list envelope, filters, facets and projection rules.
- `server-capabilities.md` — the `userState` facts and action policy built on these rows.
- `release-1.4.0.md` — migrations under the release gate, backups and clean-install checklist.
- `../AGENTS.md` — schema and migration rules enforced by tools.
