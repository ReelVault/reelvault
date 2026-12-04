# Update recovery

This page is a recovery runbook. Nothing on it runs on its own. Use it when the admin page cannot start an update, for example because the session has expired, or when an install was done by hand.

## Updating the server and the web UI together

The admin page installs the server and the web UI as one combined update. Use these calls only when the page cannot be used.

1. Preview the combined install. The response carries a `confirmToken`.

   `POST /admin/update/install-all/preview` with body `{}` (or `{ "force": true }`)

2. Confirm with that token, in the same session and with the same `force` value.

   `POST /admin/update/install-all` with body `{ "confirmToken": "<token from step 1>" }`

   The response is `{ "started": true, "versions": { "server": "<version>", "web": "<version>" } }`. Watch the progress on the admin page or in `GET /admin/update/status`, which shows the running job.

Token rules:

- A token lasts two minutes and works once. A second use is refused with `maintenance.invalid_token`.
- A token is bound to the admin who previewed it and to the state at preview time: both component versions, both archives, the active streams and `force`. Another admin is refused with `maintenance.token_wrong_actor`. A change in that state is refused with `maintenance.token_state_changed`.
- A token from one action cannot confirm another. A single-component token is refused by the combined install.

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

The same flow works for one component. Preview with `POST /admin/update/install/preview` and body `{ "target": "server" }` or `{ "target": "web" }`, then confirm with `POST /admin/update/install` and body `{ "target": "<component>", "confirmToken": "<token>" }`. A server install is refused with `update.blocked_active_streams` while streams play, unless `force` is set.

Rollback uses `POST /admin/update/rollback/preview` and `POST /admin/update/rollback` the same way.

A download can be cancelled with `POST /admin/update/cancel` and body `{ "target": "<component>" }`. Once files are being replaced the install runs to the end, and the cancel is refused with `update.not_cancellable`.

## Mixed component versions

After `update.install_rollback_failed`, or after any interrupted install, check the versions each component reports in `GET /admin/update/status`: `serverVersion` and `webVersion`. Bring the component that is ahead back to the other's version, with its single-component rollback where `serverRollbackAvailable` or `webRollbackAvailable` is true, or by installing the matching release.

## Manual installs

- `server/` and `web/` must be swapped together, from the same release pair.
- `web/version.json` is what the server reports as the installed web version. Its `version` is the release version. Its `apiContractVersion`, when present and a plain semantic version, is the API contract the web UI speaks. Without it, the release version stands in for the contract.
- After a manual install, `GET /admin/update/status` reports `contractCompatibility`. `matching` is the healthy value. `server_newer` means the web UI must be updated, `web_newer` means the server must be updated, and `updating` means a combined install is running.
- The server logs a warning at startup when the installed web UI and the server speak different contracts. It keeps starting, so the warning is the signal to act on.
