# Update recovery

This page is a recovery runbook. Nothing on it runs on its own. Use it when the admin page cannot start an update, for example because the session has expired, or when an install was done by hand.

Installs and rollbacks are two-step. The first call is a dry run (the default): it validates the action and returns a plan with a single-use `confirmToken`, changing nothing. The second call repeats the same body with `dryRun: false` and that token to actually run it. `target` is required on both calls and must be the same in each.

## Updating the server and the web UI together

The admin page installs the server and the web UI as one combined update. Use these calls only when the page cannot be used.

1. Preview the combined install. The response carries a `confirmToken`, its `expiresAt`, an `operationId` and the plan.

   `POST /admin/update/install` with body `{ "target": "all" }` (or `{ "target": "all", "force": true }`). Omitting `dryRun`, or sending `"dryRun": true`, returns the preview.

2. Confirm with that token, in the same session, with the same `target` and `force` values.

   `POST /admin/update/install` with body `{ "target": "all", "dryRun": false, "confirmToken": "<token from step 1>" }`

   The response is `{ "started": true, "versions": { "server": "<version>", "web": "<version>" } }`. Watch the progress on the admin page or in `GET /admin/update`, whose `job` field shows the running install.

Before starting, `POST /admin/update/check` (no body) forces a fresh release check, bypassing the cache; it answers with the same status resource as `GET /admin/update`. After a run, `GET /admin/update/history` lists past installs and rollbacks, newest first; each server install or rollback entry names the pre-update database backup linked to it in `backupFileName` (null when none applies or on older rows). The rollback point also records that name in `.previous/SERVER_META.json`.

Token rules:

- A token lasts two minutes and works once. A second use is refused with `maintenance.invalid_token`.
- A token is bound to the admin who previewed it and to the state at preview time: both component versions, both archives, the active streams and `force`. Another admin is refused with `maintenance.token_wrong_actor`. A change in that state is refused with `maintenance.token_state_changed`.
- A token from one action cannot confirm another. A single-component token is refused by the combined install, and vice versa.

Refusals you may see:

| Code                               | Meaning and what to do                                                                                                                                      |
| ---------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `update.contract_mismatch`         | The two releases speak different API contracts. Install the components one at a time, as below, and check `contractCompatibility` in the status afterwards. |
| `update.blocked_active_streams`    | A server restart ends every stream. Wait until playback stops, or pass `force: true` in both calls.                                                         |
| `update.asset_missing`             | The release has no archive for this platform or for one of the components.                                                                                  |
| `update.insufficient_disk_space`   | Free space in the install root is below five times the archives' size.                                                                                      |
| `update.checksum_mismatch`         | A downloaded archive does not match `SHA256SUMS.txt`. Nothing was replaced.                                                                                 |
| `update.database_integrity_failed` | The database copy failed SQLite's quick check. Nothing was replaced. Check the database before retrying.                                                    |
| `update.install_rollback_failed`   | A failed combined install could not put every replaced component back. See "Mixed component versions" below.                                                |

## Installing one component at a time

The same flow works for one component. Preview with `POST /admin/update/install` and body `{ "target": "server" }` or `{ "target": "web" }` (`dryRun` omitted or `true`), then confirm with the same call, body `{ "target": "<component>", "dryRun": false, "confirmToken": "<token>" }`. The confirmed response is `{ "started": true, "target": "<component>", "version": "<version>" }`. A server install is refused with `update.blocked_active_streams` while streams play, unless `force` is set.

Rollback uses `POST /admin/update/rollback` the same way: preview with `{ "target": "<component>" }`, then confirm with `{ "target": "<component>", "dryRun": false, "confirmToken": "<token>" }`. The rollback preview plan also reports the recorded `previousApiContractVersion` and `previousSchemaVersion`, the linked `backupFileName`, and `incompatiblePlugins` — installed plugins whose `minServerVersion` is newer than the server version the rollback would restore. Rollback swaps application files only; it never restores the database automatically.

A download can be cancelled with `POST /admin/update/cancel` and body `{ "target": "<component>" }`, while it is still downloading, verifying or extracting. Once files are being replaced the install runs to the end, and the cancel is refused with `update.not_cancellable`.

## Mixed component versions

After `update.install_rollback_failed`, or after any interrupted install, check the versions each component reports in `GET /admin/update`: `serverVersion` and `webVersion`. Bring the component that is ahead back to the other's version, with its single-component rollback where `serverRollbackAvailable` or `webRollbackAvailable` is true, or by installing the matching release.

A POSIX swap interrupted by a crash or power loss leaves a `SERVER_SWAP`/`WEB_SWAP` marker in `.previous/`. Before Bun or the database starts, the launcher recovers only the component named by its swap marker (skipping the running-process pid check) and clears that component's markers; the other component's rollback point is left untouched. Recovery restores the backed-up trees whenever a component is missing live; a version match only decides when the live tree is intact, so a stale earlier rollback point is discarded and an intact live tree is never replaced by an older version; the database is untouched. On Windows an interrupted post-exit swap is recovered at the next start: a half-moved pending release is completed when `server/` or `bun/` is missing (a never-run pending is left alone) and a missing live component is restored from `.previous/` (`.previous/SERVER_META.json` and `WEB_META.json` are POSIX-only, so Windows rollback previews report null metadata fields).

## Offline rollback when the server does not start

When the new version cannot boot, the API-based rollback above is unreachable. The release archive ships `rollback.sh` next to `start.sh` for exactly that case:

1. Stop the server (for a service install: `systemctl stop reelvault`).
2. From the folder that holds `start.sh`, run `./rollback.sh`.
3. Start the server again: `./start.sh`.

The script restores the previous `server/`, `web/`, `bun/`, `bin/` and launcher (`start.sh`/`start.bat`) from `.previous/`, keeping the replaced files in `.update-discard/`, and clears the rollback markers afterwards. It never writes to `data/`, and it refuses while the pid recorded in `data/reelvault.pid` is alive. It prints the pre-update backup linked in `.previous/SERVER_META.json` and lists the newest backups in the backups folder. The database is left as it is: an update that already migrated it can make the older server refuse to start with a newer-schema error. In that case restore the linked pre-update backup (or the newest listed backup) with `./start.sh db:restore <backup.sqlite>` while the server is stopped, as described in the maintenance guide. Rollback never restores the database automatically.

## Manual installs

- `server/` and `web/` must be swapped together, from the same release pair.
- `web/version.json` is what the server reports as the installed web version. Its `version` is the release version. Its `apiContractVersion`, when present and a plain semantic version, is the API contract the web UI speaks. Without it, the release version stands in for the contract.
- After a manual install, `GET /admin/update` reports `contractCompatibility`. `matching` is the healthy value. `server_newer` means the web UI must be updated, `web_newer` means the server must be updated, and `updating` means a combined install is running.
- The server logs a warning at startup when the installed web UI and the server speak different contracts. It keeps starting, so the warning is the signal to act on.

## Clean-install restore before setup

A new installation without any account can restore an existing ReelVault backup instead of creating the first administrator. Put the backup file (and its manifest when it has one) in the configured backups folder, then call `POST /setup/restore` with `{ "fileName": "<backup.sqlite>" }`. Like `POST /setup`, it needs the `x-setup-token` header when `SETUP_TOKEN_ENABLED=true`, otherwise a loopback request, and only while setup is still required. The default call is a dry run that returns the restore preview and a single-use `confirmToken`; repeat the body with `"dryRun": false` and that token to queue the restore (202). The server backs up the fresh database, restarts and swaps the backup in; the restored database brings its own accounts, so setup is already complete after the restart. A newer-schema backup is refused with `database.restore_newer_schema`.

After the restart, `GET /admin/database/restore-result` reports the terminal outcome once (success/failure, whether the previous database was reverted, and the duration); acknowledge it with `DELETE /admin/database/restore-result`. `GET /admin/system` also shows the last verified backup age and last restore duration.

If the installation was moved and stored absolute `paths.*` overrides still point at the old location, `bun run doctor` and the admin status report a warning naming the key and the current default; the value is not rewritten automatically.

Retention after upgrading to 1.7: automated rotation manages only timestamped automated copies and protects every pre-update copy linked from update history. Copies created before 1.7 as manual, upload or pre-restore backups share the old timestamped automated name, have no history link, and can be rotated once automated backups exceed `system.database.backupRetentionCount`; keep a copy outside the backups folder or raise the retention count before upgrading if an old manual copy must be kept indefinitely.

## Release channels (stable and RC)

The production toolchain and release archives use stable Bun and TypeScript pins from `package.json`; a release-candidate tool or dependency is allowed only when no stable version exists (accepted exception: the runtime `drizzle-orm` and `drizzle-kit` pins stay on `1.0.0-rc.6` because no stable 1.x exists). A server pre-release is tag-driven and never replaces the stable channel:

1. Set `package.json` `version` to the pre-release version (for example `1.7.0-rc.1`) and push the matching commit to `main`.
2. Tag the commit and push the tag: `git tag v1.7.0-rc.1 && git push origin v1.7.0-rc.1`. The release workflow checks that the tag matches `package.json`, `API_CONTRACT_VERSION` and the SDK pin, builds and smoke-boots the archives, and creates the GitHub release with `--prerelease` because the version carries a suffix.
3. To ship the stable release, set `package.json` to the same `X.Y.Z` without the suffix, push to `main`, and push the `vX.Y.Z` tag; the workflow publishes a normal release.

The workflow rejects an already existing tag release instead of overwriting assets. An RC is downloaded manually from the pre-release; it is not offered to clients by the normal update check.
