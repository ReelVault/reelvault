# Route migration 1.6 to 1.7

**Status:** implemented in 1.7.0 (server, SDK, website and app). Release 1.7.0 ships the new route table, and the server keeps 1.6 clients working through the compat layer described under "Compatibility with 1.6 clients" (1.8.0 likewise keeps 1.6). Two routes keep the 1.6 shape on purpose; they are listed under "Documented exceptions". Rules and reasons: `docs/api-design.md`.

**Deferred to 1.8.0 (not in 1.7.0):** `GET /me/playback-limits` and `GET /media-files/:id/segments` do not exist in 1.7.0. They are planned additions for 1.8.0 and are not claimed as NEW 1.7.0 routes below.

How to read it: `old → new`. `=` means unchanged apart from the removed trailing slash. `✗` means the route is removed and the replacement is named. **NEW** marks a route that did not exist. Paths are shown without the `/v1` prefix. Routes written with braces or commas share a row.

A coverage test compares the left column with the old route table and the right column with the real router (`docs/api-design.md`, "OpenAPI and documentation").

## System and public configuration

| Old                                                   | New                                                                                                          |
| ----------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `GET /health/live`, `/health/ready`, `/health`        | = (probes; `apiContractVersion` stays)                                                                       |
| **NEW**                                               | `GET /server` (core: `version, apiContractVersion, minWebVersion, status`; `include=capabilities`)           |
| `GET /capabilities`                                   | `GET /server/capabilities`                                                                                   |
| `GET /bootstrap`                                      | ✗ (split into `/server`, `/setup`, `/me`, `/me/navigation`, `/me/profiles/:id/preferences`, `/announcement`) |
| `GET /setup/status`                                   | `GET /setup` (core: `completed, next`)                                                                       |
| `POST /setup/`                                        | `POST /setup`                                                                                                |
| **NEW**                                               | `GET /announcement` (public, the only read)                                                                  |
| `GET /admin/announcement`                             | `GET /admin/announcement` (only if it carries fields beyond the public one; otherwise ✗)                     |
| `POST /admin/announcement`, `PUT /admin/announcement` | `PUT /admin/announcement` (upsert; `POST` ✗)                                                                 |
| `DELETE /admin/announcement`                          | =                                                                                                            |
| `WS /events/ws`                                       | =                                                                                                            |
| `POST /events/playback-sessions/:id/command`          | `POST /playback-sessions/:id/commands`                                                                       |
| `GET /catalog/filter-options`                         | `GET /metadata/filter-options` (also replaces `GET /metadata/statuses`)                                      |

## Authentication (`/auth`, credential exchange only)

| Old                                                                           | New                                                                                  |
| ----------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| `POST /auth/register`, `/auth/login`, `/auth/logout`                          | =                                                                                    |
| `POST /auth/quick-connect/{initiate,check,redeem,authorize,request,generate}` | = (six routes of the credential-exchange namespace; documented as the RPC exception) |
| `GET /auth/plugin-providers`                                                  | `GET /auth/providers`                                                                |
| `POST /auth/plugin/:providerId/{login,begin,complete}`                        | `POST /auth/providers/:providerId/{login,begin,complete}`                            |
| `POST /auth/two-factor/verify-totp`, `verify-backup-code` (sign-in)           | `POST /auth/two-factor/verify` `{ method: "totp" \| "backupCode", code }`            |
| `GET /auth/sessions`                                                          | `GET /me/sessions`                                                                   |
| `DELETE /auth/sessions`                                                       | `POST /me/sessions/revoke-others`                                                    |
| `DELETE /auth/sessions/:sessionId`                                            | `DELETE /me/sessions/:sessionId`                                                     |
| `POST /auth/change-password`                                                  | `PUT /me/password`                                                                   |
| `POST /auth/two-factor/enable`                                                | `POST /me/two-factor`                                                                |
| `POST /auth/two-factor/verify-totp` (finishing enablement)                    | `POST /me/two-factor/confirm`                                                        |
| `POST /auth/two-factor/disable`                                               | `POST /me/two-factor/disable`                                                        |
| `GET /auth/two-factor/backup-codes`                                           | `GET /me/two-factor` (core: `enabled, backupCodesRemaining`)                         |
| `POST /auth/two-factor/generate-backup-codes`                                 | `POST /me/two-factor/backup-codes`                                                   |

## Identity, profiles and preferences (`/me`)

| Old                                          | New                                                                                               |
| -------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `GET /me`                                    | = (core: `session, user, profile`; frozen)                                                        |
| **NEW**                                      | `GET /me/permissions`, `GET /me/navigation`                                                       |
| `GET /profiles`, `POST /profiles`            | `GET /me/profiles`, `POST /me/profiles`                                                           |
| `GET/PATCH/DELETE /profiles/:id`             | `GET/PATCH/DELETE /me/profiles/:id`                                                               |
| `POST /profiles/:id/avatar`                  | `PUT /me/profiles/:id/avatar`                                                                     |
| `GET /profiles/:id/pin`                      | ✗ (field `hasPin` in the profile core)                                                            |
| `POST /profiles/switch`                      | `PATCH /me/sessions/current` `{ profileId }`                                                      |
| `GET/PATCH/DELETE /profiles/:id/preferences` | `GET/PATCH/DELETE /me/profiles/:id/preferences` (`GET` returns effective values; `DELETE` resets) |
| `POST /profiles/:id/preferences/copy`        | `POST /me/profiles/:id/preferences/copy`                                                          |
| `GET /profiles/preferences/defaults`         | `GET /preferences/defaults`                                                                       |
| `GET /profiles/policies`                     | `GET /profile-policies`                                                                           |

## Title state of the caller (`/me`)

| Old                                                                                      | New                                                                                                                                                                                                                                            |
| ---------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /me/continue-watching`                                                              | = (`Page`)                                                                                                                                                                                                                                     |
| **NEW**                                                                                  | `PATCH /me/continue-watching/:metadataId` `{ dismissed?, pinned? }` (at least one field; `dismissed: false` restores a hidden title; unknown title answers 404, as on the pin/hide routes, except a patch that only unpins, which answers 204) |
| `PUT/DELETE /me/continue-watching/pins/:metadataId`                                      | `PUT/DELETE /me/continue-watching/:metadataId/pin`                                                                                                                                                                                             |
| `DELETE /me/continue-watching/:metadataId`                                               | =                                                                                                                                                                                                                                              |
| `GET /me/playback-progress/:metadataId`, `GET /metadata/:id/progress`                    | `GET /me/playback-progress?metadataId=` (the title aggregate with per-file progress, resolved on the server; not a `Page`); the series aggregate is `GET /me/series/:metadataId/progress`                                                      |
| `PUT/DELETE /me/media-files/:id/playback-progress`                                       | `GET /me/playback-progress?metadataId=`, `PUT/DELETE /me/playback-progress/:mediaFileId`                                                                                                                                                       |
| `GET /me/watchlist`                                                                      | `GET /me/playlists/default/items` (served to 1.6 clients by the compat layer in the old shape; the old rows carry `counts` per type)                                                                                                           |
| `POST /me/watchlist`                                                                     | `POST /me/playlists/default/items` (compat answers `{ success }`); `POST /me/watchlist/toggle` stays compat-only, decided by the current membership                                                                                            |
| `GET/DELETE /me/watchlist/:metadataId`                                                   | `GET/DELETE /me/playlists/default/items/:metadataId` (compat answers `{ inWatchlist }` / `{ success, removed }`)                                                                                                                               |
| `DELETE /me/watchlist`                                                                   | `DELETE /me/playlists/default/items` (empties the default list; the list itself stays)                                                                                                                                                         |
| `POST /me/watchlist/bulk`                                                                | `POST /me/playlists/default/items/bulk-create`, `bulk-delete`                                                                                                                                                                                  |
| `GET /me/watchlist/statuses`, `GET /me/watch-statuses`                                   | `GET /metadata?metadataIds=…&include=state`                                                                                                                                                                                                    |
| `GET /me/watched-history`, `POST /me/watched-history`                                    | = (filters `metadataId`, `mediaFileId`, `from`, `to`)                                                                                                                                                                                          |
| `GET /metadata/:id/history`, `POST /metadata/:id/history`                                | `GET /me/title-history/:metadataId`, `POST /me/title-history/:metadataId` (caller-owned, so under `/me`; the POST answers 204)                                                                                                                 |
| `DELETE /metadata/:id/history/:historyId`                                                | `DELETE /me/watched-history/:historyId`                                                                                                                                                                                                        |
| `DELETE /me/watched-history`                                                             | = (clears the history; requires `confirm`)                                                                                                                                                                                                     |
| `POST /me/watch-state/bulk`                                                              | `POST /me/watched-history/bulk-create` (mark watched), `bulk-delete` (mark unwatched; also removes progress), at most 500                                                                                                                      |
| `GET /me/watched-history/:metadataId/watched`                                            | ✗ (`include=state`)                                                                                                                                                                                                                            |
| `GET /me/watched-history/insights`, `/wrapped`                                           | `GET /me/insights`, `GET /me/wrapped`                                                                                                                                                                                                          |
| `GET /me/history/export`                                                                 | `GET /me/watched-history/export`                                                                                                                                                                                                               |
| `GET /me/ratings`                                                                        | = (core: `rating` 0–2 only; the exact 0–10 value is gone)                                                                                                                                                                                      |
| `POST /me/ratings`, `PUT /me/ratings/:metadataId`                                        | `PUT /me/ratings/:metadataId` (`rating` 0–2 only; a 1.6 `ratingValue` is converted to its bucket by the compat layer)                                                                                                                          |
| `DELETE /me/ratings/:metadataId`                                                         | =                                                                                                                                                                                                                                              |
| `GET /metadata/:id/up-next`                                                              | `GET /me/series/:metadataId/up-next`                                                                                                                                                                                                           |
| `GET/PUT /me/next-up/rules`                                                              | =                                                                                                                                                                                                                                              |
| `PUT/DELETE /me/next-up/rejections/:id`, `/rewatch/:id`                                  | `PATCH /me/series/:metadataId/preferences` (fields `nextUp.rejected`, `nextUp.rewatch`)                                                                                                                                                        |
| `GET/PUT /me/series-preferences/:id` and `/order`, `/subtitle-delay`                     | `GET/PATCH /me/series/:metadataId/preferences` (fields `specialsPolicy`, `order`, `subtitleDelayMs`)                                                                                                                                           |
| `GET /me/stream-prefs/:mediaFileId`, `GET/PUT/DELETE /me/media-files/:id/subtitle-delay` | `GET/PATCH /me/media-files/:mediaFileId/preferences` (field `subtitleDelayMs`; track selection is read-only)                                                                                                                                   |
| `GET /me/playback-suggestions`, `/:metadataId`                                           | = (without watchlist flags)                                                                                                                                                                                                                    |
| `GET /metadata/:id/episodes/:eid/neighbors`                                              | `GET /episodes/:id/neighbors?order=`                                                                                                                                                                                                           |

## Content that belongs to the caller

| Old                                                                                     | New                                                                                                                                                                                                                             |
| --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET/POST /playlists`, `PATCH/DELETE /playlists/:id`                                    | `GET/POST /me/playlists`, **NEW** `GET /me/playlists/:id`, `PATCH/DELETE`                                                                                                                                                       |
| `GET/POST /playlists/:id/items`, `DELETE .../items/:itemId`, `PUT .../items/order`      | the same under `/me/playlists/:id/items`                                                                                                                                                                                        |
| `GET /notifications`, `GET /notifications/page`                                         | `GET /me/notifications` (`Page`; `/page` ✗), **NEW** `GET /me/notifications/types` (distinct types of the caller)                                                                                                               |
| `GET /notifications/unread-count`                                                       | ✗ (`GET /me/notifications?read=false`, read `total`)                                                                                                                                                                            |
| `PATCH /notifications` (mark all read)                                                  | `POST /me/notifications/bulk-update` `{ ids \| all, patch: { read: true } }`                                                                                                                                                    |
| `PATCH/DELETE /notifications/:id`                                                       | `PATCH/DELETE /me/notifications/:id`                                                                                                                                                                                            |
| `POST /notifications/delete`                                                            | `POST /me/notifications/bulk-delete`                                                                                                                                                                                            |
| `POST/GET /notifications/devices`, `DELETE .../:id`                                     | `POST/GET /me/push-devices`, `DELETE /me/push-devices/:id`                                                                                                                                                                      |
| `GET /downloads`                                                                        | `GET /me/downloads` (`Page`)                                                                                                                                                                                                    |
| `GET /downloads/:id/status`                                                             | `GET /me/downloads/:id` (`404` instead of `null`)                                                                                                                                                                               |
| `GET /downloads/:id/file`, `POST .../cancel`, `.../retry`, `DELETE /:id`, `PUT .../pin` | the same under `/me/downloads/:id`                                                                                                                                                                                              |
| `POST /downloads/prepare`                                                               | `POST /me/downloads` `{ mediaFileId }`                                                                                                                                                                                          |
| `POST /downloads/seasons`, `POST /downloads/smart`                                      | ✗ → `POST /me/downloads/bulk-create` `{ scope: "season", seasonId, quality?, force? }` / `{ scope: "next-episodes", metadataId, dryRun?, quality?, limit? }` (`limit` 1–20; `dryRun: true` answers the plan and queues nothing) |
| `GET /downloads/smart/:metadataId/plan`                                                 | `GET /me/downloads/plan?metadataId=&count=`                                                                                                                                                                                     |
| `POST /downloads/bulk`                                                                  | `POST /me/downloads/bulk-cancel`, `bulk-retry`, `bulk-delete` (at most 50)                                                                                                                                                      |
| `GET /downloads/auto-delete/preview`                                                    | `GET /me/downloads/auto-delete/preview`                                                                                                                                                                                         |

## Discovery

| Old                                            | New                                                                                                                                                                         |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /discover` (index), `GET /discover/top10` | `GET /discover` is gone: its sections became `/discover/recommendations`, `/discover/trending` and `/discover/recently-added`; `/discover/top10` became `/discover/popular` |
| **NEW**                                        | `GET /discover/recommendations?type=` (`include=reasons`), `GET /discover/trending`, `GET /discover/recently-added?type=`, `GET /discover/popular?basis&window&type&limit`  |
| "recently added"                               | `GET /discover/recently-added?type=` (keeps the new-content call-outs)                                                                                                      |
| `GET /discover/upcoming`                       | `GET /calendar?from=&to=`                                                                                                                                                   |
| `GET /discover/random`                         | =                                                                                                                                                                           |
| `GET /search`                                  | = (local search)                                                                                                                                                            |
| `GET /metadata/search/global`                  | `GET /search?types=movie,tv_show`                                                                                                                                           |
| `POST /providers/search`                       | `GET /lookup/metadata?q=&type=&providerId=`                                                                                                                                 |
| `POST /subtitles/search`                       | `GET /lookup/subtitles?mediaFileId=&language=`                                                                                                                              |

## Catalog

| Old                                                                                     | New                                                                                                                  |
| --------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `GET /metadata`, `POST /metadata`                                                       | = (`ids`, `include`, `sortBy=recentlyAdded`)                                                                         |
| `GET /metadata/facets`                                                                  | =                                                                                                                    |
| `GET /metadata/statuses`                                                                | ✗ (inside `/metadata/filter-options`)                                                                                |
| `GET /metadata/:id`                                                                     | = (`include`, see `docs/api-design.md`)                                                                              |
| `GET /metadata/:id/details-view`                                                        | ✗                                                                                                                    |
| `PATCH /metadata/:id`, `DELETE /metadata/:id`                                           | =                                                                                                                    |
| `POST /metadata/bulk-delete`                                                            | =                                                                                                                    |
| `POST /metadata/:id/refresh-images`, `POST /metadata/bulk-refresh-images`               | `POST /metadata/:id/refresh` `{ scope: "all" \| "images" }`                                                          |
| `POST /admin/refresh-metadata`                                                          | ✗ (= `POST /metadata/:id/refresh`)                                                                                   |
| `POST /metadata/:id/rematch`                                                            | =                                                                                                                    |
| `POST /metadata/:id/providers`                                                          | `POST /metadata/:id/provider-links`                                                                                  |
| `GET /metadata/:id/images/options`, `POST .../images/select`, `POST .../images/upload`  | `GET /metadata/:id/image-candidates`, `PUT /metadata/:id/images/:kind` (JSON selects a candidate, multipart uploads) |
| `GET /metadata/:id/similar`                                                             | =                                                                                                                    |
| `POST /metadata/:id/merge` (public), `POST /admin/metadata/:id/merge/preview`, `/merge` | `POST /metadata/:id/merge` `{ dryRun }` (admin role)                                                                 |
| `POST /admin/metadata/:id/split/preview`, `/split`                                      | `POST /metadata/:id/split` `{ dryRun }`                                                                              |
| `DELETE /admin/metadata/orphans`                                                        | = (still served in 1.7; queues the orphan-metadata sweep, `202`)                                                     |
| `GET /collections`, `GET /collections/:id`, `PATCH /admin/collections/:id`              | `GET /collections`, `GET/PATCH /collections/:id`                                                                     |
| `PUT /admin/collections/:id/order`                                                      | `PUT /collections/:id/order`                                                                                         |
| `GET /companies`, `/companies/:id`, `/companies/:id/metadata`                           | =                                                                                                                    |
| `GET /genres`, `/genres/:id`, `/keywords`, `/keywords/:id`                              | =                                                                                                                    |
| `GET /people`, `/people/:id`                                                            | =                                                                                                                    |
| `POST /people/:id/refresh`, `/refresh-image`, `/bulk-refresh`                           | `POST /people/:id/refresh` `{ scope }`, `POST /people/bulk-refresh`                                                  |
| `GET /images/:id`, `DELETE /images/:id`                                                 | =                                                                                                                    |
| `GET /seasons`, `GET /seasons/:id`                                                      | =                                                                                                                    |
| `GET /episodes`, `GET /episodes/:id`                                                    | = (`include=state`)                                                                                                  |
| `POST /episodes/:id/refresh`, `/refresh-image`, `/bulk-refresh`                         | `POST /episodes/:id/refresh` `{ scope }`, `POST /episodes/bulk-refresh`                                              |
| `GET /providers`, `GET /providers/configurations`, `GET /admin/providers`               | `GET /providers` (core holds `enabled`, `priority`)                                                                  |
| `PATCH /admin/providers/:id`, `PUT /admin/providers/order`                              | `PATCH /providers/:id`, `PUT /providers/order`                                                                       |

## Libraries

| Old                                                                              | New                                                                       |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| `GET/POST /libraries`, `GET/PATCH/DELETE /libraries/:id`, `PUT /libraries/order` | = (`include=actions,scan`; admin-only `health`, `paths`, `configuration`) |
| `GET /libraries/scan-progress`                                                   | ✗ (`GET /libraries?include=scan`)                                         |
| `GET /libraries/health`                                                          | ✗ (`GET /libraries?include=health`; admin-only)                           |
| `POST /libraries/scan`                                                           | `POST /libraries/bulk-scan` `{ ids \| all }`                              |
| `POST /libraries/:id/scan`                                                       | `POST /libraries/:id/scan` (`202`)                                        |
| `POST /libraries/:id/scan/cancel`                                                | `DELETE /libraries/:id/scan`                                              |
| **NEW**                                                                          | `GET /libraries/:id?include=scan` (progress of the current scan)          |
| `POST /libraries/:id/paths/:pathId/scan`                                         | =                                                                         |
| `POST/DELETE /libraries/:id/image`                                               | `PUT/DELETE /libraries/:id/image`                                         |
| `GET/PUT/DELETE /libraries/:id/icon`                                             | =                                                                         |
| `GET /libraries/:id/metadata-sidecars/assets`                                    | `GET /libraries/:id/sidecar-assets` (`Page`)                              |

Library filesystem paths are administrator-only: `include=paths` and `include=health` are omitted for other callers, and `siblings=true` leaves `paths` out of the library and every sibling. The 1.6 compatibility reads inherit this restriction; `GET /libraries/health` answers a non-administrator an empty `data` list instead of paths.

A media file's nested `library` relation carries only the library's public core (`id`, `name`, `type`, `sortOrder`, `imageId`, `icon`, timestamps). The 1.6 playback view keeps exactly that set: its library object never carries the scan, storage or provider policy an administrator reads under `include=configuration`.

## Files, playback and subtitles

| Old                                                                                                              | New                                                                                                           |
| ---------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `GET /media-files`, `GET/PATCH/DELETE /media-files/:id`                                                          | = (`include=state,actions,streams,artifacts,chapters`)                                                        |
| `POST /media-files/bulk-delete`                                                                                  | =                                                                                                             |
| `POST /media-files/refresh`, `POST /media-files/bulk-refresh`                                                    | `POST /media-files/bulk-refresh` `{ ids \| all }`                                                             |
| `POST /media-files/:id/refresh`                                                                                  | =                                                                                                             |
| `POST /media-files/:id/scan`                                                                                     | `POST /media-files/:id/verify` (existence, readability, ffprobe; distinct from a library scan)                |
| `POST /media-files/:id/reassign`                                                                                 | =                                                                                                             |
| `GET /media-files/:id/artifacts`, `/artifacts/:artifactId`                                                       | =                                                                                                             |
| `GET /media-files/:id/chapters`                                                                                  | =                                                                                                             |
| `GET/POST/DELETE /media-files/:id/markers`                                                                       | =                                                                                                             |
| `GET /media-files/markers` (admin), `/markers/export`, `/markers/import`                                         | `GET /markers`, `GET /markers/export`, `POST /markers/import`                                                 |
| **NEW**                                                                                                          | `POST/DELETE /media-files/:id/trickplay`                                                                      |
| `GET /playback-sessions/view/:mediaFileId`                                                                       | ✗ (server compat surface for 1.6; player sections opt-in via `include`)                                       |
| `POST /playback-sessions`                                                                                        | = (creates a session)                                                                                         |
| `GET /playback-sessions/mine`                                                                                    | `GET /me/playback-sessions`                                                                                   |
| `DELETE /playback-sessions/mine`                                                                                 | `POST /me/playback-sessions/bulk-delete` `{ all: true }`                                                      |
| **NEW**                                                                                                          | `GET /playback-sessions/:id` (`include=transcode,diagnostics`)                                                |
| `POST /playback-sessions/:id/switch`                                                                             | = `POST /playback-sessions/:id/switch` (a replacement session, not a state change)                            |
| `POST /playback-sessions/:id/seek`, `/heartbeat`                                                                 | =                                                                                                             |
| `GET /playback-sessions/:id/transcode-progress`, `/diagnostics`                                                  | = (parity with `include`)                                                                                     |
| `GET /playback-sessions/:id/playlist`, `/segments/:segment`                                                      | = (HLS data plane)                                                                                            |
| `POST /playback-sessions/:id/cast-url`                                                                           | `POST /playback-sessions/:id/cast-links`                                                                      |
| `GET /playback-sessions/:id/cast/:link/playlist`, `/segments/:segment`                                           | =                                                                                                             |
| `DELETE /playback-sessions/:id`                                                                                  | =                                                                                                             |
| `GET /subtitles`, `GET/PATCH/DELETE /subtitles/:id`, `GET /subtitles/:id/content`, `POST /subtitles/bulk-delete` | = (filter `mediaFileId`)                                                                                      |
| `POST /subtitles`, `POST /subtitles/upload`, `POST /subtitles/providers/:id/download`                            | `POST /subtitles` (multipart uploads; JSON `{ mediaFileId, providerId, resultId }` downloads from a provider) |
| `GET /subtitles/providers`, `PATCH /subtitles/providers/:id`                                                     | `GET /subtitle-providers`, `PATCH /subtitle-providers/:id`                                                    |

## Plugins (public)

| Old                                                                                   | New                    |
| ------------------------------------------------------------------------------------- | ---------------------- |
| `GET /plugins`                                                                        | =                      |
| `GET /plugins/ui/manifest`, `/plugins/ui/:id/*`                                       | =                      |
| `GET/POST/PUT/PATCH/DELETE /plugins/:id` and `/plugins/:id/*` (plugin-defined routes) | `ANY /ext/:pluginId/*` |

## Administration: accounts and access

| Old                                                                                                | New                                                                                              |
| -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `GET/POST /admin/users`, `GET/PATCH /admin/users/:id`                                              | =                                                                                                |
| `DELETE /admin/users/:id`                                                                          | same route, answers `204` instead of 1.6's `200 { success }` (read the status, not a body)       |
| `GET /admin/users/:id/full`                                                                        | ✗ (`GET /admin/users/:id?include=profiles`)                                                      |
| `GET /admin/users/:id/sessions`, `DELETE .../sessions/:sid`                                        | `GET /admin/sessions?userId=`, `DELETE /admin/sessions/:id`                                      |
| `POST /admin/users/sessions/revoke`                                                                | `POST /admin/sessions/bulk-revoke` (`dryRun`, at most 100 users)                                 |
| `GET/POST /admin/users/:uid/profiles`, `PATCH .../profiles/:pid`                                   | =                                                                                                |
| `DELETE .../profiles/:pid`                                                                         | same route, answers `204` instead of 1.6's `200 { success }` (read the status, not a body)       |
| `GET/PATCH/DELETE /admin/users/:uid/profiles/:pid/preferences`                                     | =                                                                                                |
| `POST .../profiles/progress-transfer/preview`, `.../progress-transfer`                             | `POST /admin/users/:uid/profiles/progress-transfer` `{ dryRun }`                                 |
| `POST /admin/users/:id/password`                                                                   | `PUT /admin/users/:id/password`                                                                  |
| `POST /admin/registration-invites`                                                                 | = (**NEW** `GET` list and `DELETE /:id`)                                                         |
| `GET/POST /admin/api-keys`, `PATCH/DELETE /admin/api-keys/:id`, `POST .../rotate`                  | =                                                                                                |
| `GET/POST /admin/profile-policies`, `PATCH/DELETE /:id`, `GET .../rules`, `/templates`, `/ratings` | `/profile-policies` with the same structure (read for signed-in users, write for the admin role) |
| `GET /admin/audit`, `/summary`, `/export`                                                          | =                                                                                                |
| `GET /admin/audit/options`                                                                         | `GET /admin/audit/facets`                                                                        |

## Administration: operations and jobs

| Old                                                                                                | New                                                                                                                                                                          |
| -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /admin/workers`                                                                               | = (**NEW** `GET /admin/workers/:id`)                                                                                                                                         |
| `GET /admin/workers/watchdog`                                                                      | =                                                                                                                                                                            |
| `POST /admin/workers/:id/run`, `POST /admin/workers/:id/cancel`                                    | =                                                                                                                                                                            |
| `PUT /admin/workers/:id/triggers`, `PUT /admin/workers/:id/enabled`                                | `PATCH /admin/workers/:id` `{ enabled?, triggers? }`                                                                                                                         |
| `POST /admin/workers/categories/:category/run`                                                     | `POST /admin/workers/bulk-run` `{ category \| ids }`                                                                                                                         |
| `POST /admin/workers/cancel-all`                                                                   | `POST /admin/workers/bulk-cancel` `{ all, dryRun }`                                                                                                                          |
| `POST /admin/workers/purge-history`                                                                | `POST /admin/jobs/bulk-delete` `{ status, olderThan, dryRun }` (purges jobs and operations)                                                                                  |
| `GET /admin/workers/jobs`, `/jobs/:id`, `POST .../cancel`, `.../retry`                             | `GET /admin/jobs`, `GET /admin/jobs/:id`, `POST /admin/jobs/:id/cancel`, `/retry`                                                                                            |
| `GET /admin/workers/operations`, `GET .../:id`, `POST .../:id/cancel`, `.../resume`                | `GET /admin/operations`, `GET /admin/operations/:id`, `POST .../cancel`, `.../resume`                                                                                        |
| `GET /admin/workers/operations/:id/jobs`                                                           | `GET /admin/operations/:id/jobs`                                                                                                                                             |
| `POST /admin/workers/operations/cancel-all`                                                        | `POST /admin/operations/bulk-cancel`                                                                                                                                         |
| `GET /admin/maintenance/status/:operationId`                                                       | ✗ (`GET /admin/operations/:id`)                                                                                                                                              |
| `GET /admin/trickplay/operations/:id/report`                                                       | `GET /admin/operations/:id/report`                                                                                                                                           |
| `GET /admin/live-activity`, `/history`, `/:sessionId/log`, `DELETE /:sessionId`, `POST /terminate` | `GET /admin/playback-sessions` (filter `status`), `GET /admin/playback-sessions/:id/log`, `DELETE /admin/playback-sessions/:id`, `POST /admin/playback-sessions/bulk-delete` |

## Administration: system, data, plugins, updates

| Old                                                                                            | New                                                                                                                                          |
| ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /admin/settings`, `PATCH /admin/settings`, `GET /admin/settings/export`                   | =                                                                                                                                            |
| `POST /admin/settings/import/preview`, `/import`                                               | `POST /admin/settings/import` `{ dryRun }`                                                                                                   |
| `POST /admin/settings/reset/preview`, `/reset`                                                 | `POST /admin/settings/reset` `{ dryRun }`                                                                                                    |
| `GET /admin/stats`                                                                             | `GET /admin/system`                                                                                                                          |
| `GET /admin/resources`, `/resources/export`                                                    | `GET /admin/system/resources`, `/export`                                                                                                     |
| `GET /admin/cache-stats`                                                                       | `GET /admin/system/caches`                                                                                                                   |
| `POST /admin/image-cache/purge`                                                                | `DELETE /admin/system/caches/images`                                                                                                         |
| `GET /admin/processes`                                                                         | `GET /admin/system/processes`                                                                                                                |
| `GET /admin/ffmpeg-capabilities`, `POST .../refresh`                                           | `GET /admin/system/ffmpeg`, `POST /admin/system/ffmpeg/refresh`                                                                              |
| `GET /admin/network/remote-access`                                                             | `GET /admin/system/remote-access`                                                                                                            |
| `GET /admin/pre-major-checklist`                                                               | `GET /admin/system/upgrade-readiness`                                                                                                        |
| `GET /admin/diagnostics`                                                                       | `GET /admin/system/diagnostics`                                                                                                              |
| `GET /admin/dashboard`, `/dashboard-view`                                                      | ✗                                                                                                                                            |
| `GET /admin/analytics`                                                                         | =                                                                                                                                            |
| `GET/PATCH /admin/notification-webhook`                                                        | =                                                                                                                                            |
| `GET /admin/filesystem/browse`                                                                 | `GET /admin/directories?path=`                                                                                                               |
| `GET /admin/sidecars/orphans`, `/orphans/export`                                               | =                                                                                                                                            |
| `DELETE /admin/sidecars/orphans`, `POST .../orphans/move`                                      | `POST /admin/sidecars/orphans/bulk-delete`, `bulk-move`                                                                                      |
| `POST /admin/sidecars/rebuild/dry-run`, `/rebuild`, `/save`                                    | `POST /admin/sidecars/rebuild` `{ libraryId \| metadataIds, dryRun }` (`save` ✗)                                                             |
| `GET /admin/logs/files`, `/logs/download`, `DELETE /admin/logs`                                | `GET /admin/log-files`, `GET /admin/log-files/:name`, `DELETE /admin/log-files/:name`                                                        |
| `GET /admin/logs` (entries), `GET /admin/logs/bundle`                                          | `GET /admin/logs` (`Page`), `GET /admin/log-files/bundle`                                                                                    |
| `DELETE /admin/logs/cleanup`                                                                   | `POST /admin/log-files/bulk-delete` `{ olderThanDays, dryRun }`                                                                              |
| `GET/POST /admin/database/backups`, `POST .../backups/upload`, `DELETE .../:name`              | `GET/POST /admin/database/backups` (multipart uploads), `DELETE .../:name`                                                                   |
| `GET /admin/database/backups/:name/download`                                                   | `GET /admin/database/backups/:name` (the resource itself is the file)                                                                        |
| `GET /admin/database/migrations`, `/integrity`, `POST /optimize`                               | =                                                                                                                                            |
| `POST /admin/database/restore/preview`, `/restore`                                             | `POST /admin/database/restore` `{ dryRun }` (`confirmToken` without `dryRun` is a 1.6 apply)                                                 |
| `GET /admin/backups/targets`, `POST .../:id/test`, `POST .../:id/run`                          | `GET /admin/backup-targets`, `POST /admin/backup-targets/:id/test`, `/run`                                                                   |
| `GET /admin/trickplay/stats`, `/artifacts/stats`                                               | `GET /admin/trickplay`, `GET /admin/trickplay/artifacts`                                                                                     |
| `POST /admin/trickplay/generate/:id`, `DELETE /admin/trickplay/media/:id`                      | `POST/DELETE /media-files/:id/trickplay`                                                                                                     |
| `POST /admin/trickplay/generate-all`, `/regenerate`                                            | `POST /admin/trickplay/bulk-generate` (missing only), `POST /admin/trickplay/bulk-regenerate` `{ scope, id \| ids, force }`                  |
| `POST /admin/trickplay/media/delete`                                                           | `POST /admin/trickplay/bulk-delete` (at most 500)                                                                                            |
| `GET /admin/derivatives/summary`                                                               | `GET /admin/derivatives`                                                                                                                     |
| `POST /admin/derivatives/trickplay/migrate`                                                    | `POST /admin/derivatives/trickplay/bulk-migrate` (`dryRun`)                                                                                  |
| `POST /admin/derivatives/trickplay/orphans`                                                    | `POST /admin/derivatives/trickplay/orphans/bulk-delete`                                                                                      |
| `GET /admin/downloads/jobs`, `DELETE .../jobs/:id`, `GET /admin/downloads/auto-delete/preview` | `GET /admin/downloads`, `DELETE /admin/downloads/:id`, `GET /admin/downloads/auto-delete`                                                    |
| `GET/POST /admin/curation/findings*`, `/import`, `/block`, `/audit`, `/decode-check`           | = for `findings`, `/import`, `/audit`, `/decode-check`; list-taking `match`, `ignore` and `block` are `POST /admin/curation/findings/bulk-*` |
| `GET /admin/update/status`, `POST .../check`, `.../cancel`, `GET .../history`                  | `GET /admin/update`, `POST /admin/update/check`, `POST /admin/update/cancel`, `GET /admin/update/history`                                    |
| `POST /admin/update/install/preview`, `/install`, `/install-all/preview`, `/install-all`       | `POST /admin/update/install` `{ target: "server" \| "web" \| "all", dryRun }` (`confirmToken` without `dryRun` is a 1.6 apply)               |
| `POST /admin/update/rollback/preview`, `/rollback`                                             | `POST /admin/update/rollback` `{ target: "server" \| "web", dryRun, confirmToken? }` (`confirmToken` without `dryRun` is a 1.6 apply)        |
| `GET /admin/plugins`, `GET /admin/plugins/:id`, `GET .../contributions`                        | = (`include=contributions,config,grant`; the `contributions` route stays for parity)                                                         |
| `POST /admin/plugins/reload`                                                                   | `POST /admin/plugins/bulk-reload`                                                                                                            |
| `POST /admin/plugins/:id/reload`                                                               | =                                                                                                                                            |
| `POST /admin/plugins/:id/enable`, `/disable`, `PUT .../pin`                                    | `PATCH /admin/plugins/:id` `{ enabled?, pinned? }`                                                                                           |
| `POST /admin/plugins/bulk`                                                                     | `POST /admin/plugins/bulk-update` `{ ids, patch }`                                                                                           |
| `GET/PUT/DELETE /admin/plugins/:id/ui`                                                         | =                                                                                                                                            |
| `GET /admin/plugins/:id/grant`, `POST .../grant/approve`, `/revoke`                            | `GET/PUT /admin/plugins/:id/grant` `{ approved }`                                                                                            |
| `PUT /admin/plugins/:id/csp`                                                                   | `PATCH /admin/plugins/:id` `{ cspEnabled }`                                                                                                  |
| `GET/PUT /admin/plugins/:id/config`, `POST .../config/reset`                                   | `GET/PUT/DELETE /admin/plugins/:id/config` (`DELETE` resets)                                                                                 |
| `GET .../config/export`, `POST .../config/import`                                              | =                                                                                                                                            |
| `GET /admin/plugins/operations/stats`, `POST .../operations/:id/reset`                         | `GET /admin/plugins/call-stats`, `DELETE /admin/plugins/:id/call-stats`                                                                      |
| `GET/POST /admin/plugins/repositories`, `PATCH/DELETE .../:id`, `POST .../:id/refresh`         | `/admin/plugin-repositories` with the same structure                                                                                         |
| `GET /admin/plugins/catalog`, `POST .../catalog/install`                                       | `GET /admin/plugin-catalog`, `POST /admin/plugins` `{ source: { catalogId } }`                                                               |
| `POST /admin/plugins/validate`, `POST /admin/plugins/install-upload`                           | `POST /admin/plugins/uploads/validate`, `POST /admin/plugins/uploads` (multipart)                                                            |
| `POST /admin/plugins/:id/uninstall`                                                            | `DELETE /admin/plugins/:id`                                                                                                                  |

## Compatibility with 1.6 clients

`src/api/routes/compat/api-1-6.routes.ts` is the one place that keeps the 1.6 paths answering, so the mobile and TV app keeps working until its update is installed. Each route there rewrites the request onto the 1.7 route that owns the behavior, dispatches it to the real router, and maps the answer back to the 1.6 shape; no rule is repeated, so authorization, validation and rate limits are the 1.7 route's own. The routes are hidden from OpenAPI, absent from the SDK, and every answer carries `Deprecation: true`; the first use of each route per process is logged. The scope is the routes the released app (0.5.x, SDK 1.6.1) and the released web page (1.6.1) call and that 1.7 renamed; the web page is installed separately from the server, so a 1.7 server can run next to a 1.6 page. Routes whose path stayed the same (`POST /admin/update/install`, `POST /admin/update/rollback`, `POST /admin/database/restore`) accept a 1.6 apply request that sends its `confirmToken` without `dryRun`. `GET /health` reports `OLDEST_SERVED_API_CONTRACT` (1.6.0) as `apiContractVersion`, so a 1.6 web page, which blocks itself when the server's contract is newer than its own, keeps working; `GET /server` carries the real contract, and its `minWebVersion` is the same constant: a 1.7 page shows an update banner for a newer server and blocks only below that minimum. Remove the file, its mount in `http-app.factory.ts` and raise the constant when the 1.6 clients are gone.

### The rule for every release

Old clients (the web page, the mobile and TV app, plugin scripts) update on their own schedule, so the server alone keeps them working. A client must never be unable to reach even the update screen because the server is newer.

1. **A route is never removed or renamed without a compat entry.** When a release changes a route, the same change adds the old path to the compat table. `src/api/routes/compat/api-1-6-routes.definitions.ts` lists every route of the 1.6.1 server (read from its router at the `v1.6.1` tag); `api-1-6.inventory.test.ts` fails when one of them has no answer. `api-1-6.routes.targets.test.ts` fails when a rewrite points at a route 1.7 does not have.
2. **The next contract does the same.** When 1.8 ships, its first change snapshots the 1.7 route table into `api-1-7-routes.definitions.ts` and adds the matching test; 1.6 stays covered until `OLDEST_SERVED_API_CONTRACT` is raised in a release that says so in the CHANGELOG.
3. **No client is ever locked out.** `GET /health` reports `OLDEST_SERVED_API_CONTRACT` as `apiContractVersion`, so an old page that compares it with its own build sees no difference. `GET /server` carries the real contract and a `minWebVersion` equal to the same constant. The current web page shows a banner for a newer server and blocks only below that minimum.
4. **The web page is installed separately from the server**, so a server released before its page, or with no page at all, still serves the page that is on disk. A server update replaces `server`, `bun`, `bin` and the launch scripts and leaves `web/` alone (pinned by `update-swap.utils.test.ts`).

## Decisions confirmed during implementation

These follow from the rules and need no product decision:

1. **Confirmed (code, 2026-12-11):** `GET /catalog/filter-options` and `GET /metadata/facets` differ. `filter-options` is a global list of values with title counts and no profile or filter scope; `facets` is profile-aware, scoped by the active filters and reports `exhaustive`. Both stay: `GET /metadata/filter-options` (values) and `GET /metadata/facets` (counts). Open point: `filter-options` ignores the profile policy, so a restricted profile can be offered values that exist only on excluded titles; decide during the gap audit whether to scope it.
2. **Confirmed:** `switch` creates a replacement session with a new id (`replacedSessionId`), a new playlist URL and slot accounting. It is not an attribute change, so it stays an action: `POST /playback-sessions/:id/switch`.
3. **Confirmed:** both take lists (up to 50 paths) and `match` already has `dryRun`. They become `POST /admin/curation/findings/bulk-match` and `bulk-ignore` with the bulk response shape.
4. **Confirmed:** it already queues an operation and answers `202` with `operationId`. It is not a `DELETE` of a resource; it becomes an action that returns `202` + `Location` to `/admin/operations/:id`.
5. **Confirmed:** same `AnnouncementSchema`; the admin read only also returns an inactive announcement. One resource `GET /announcement` (public: active only; admin: the stored one with its `active` flag) with role-checked writes.
6. Open: whether clients exist outside the `app`, `website` and `sdk` repositories. They need the same migration; this table is the checklist.
7. `GET /me/series/:id/...` takes the `metadataId` of a series; for a film it answers `404`.
8. Renaming plugin routes to `/ext/:pluginId/*` changes the contract for plugin authors: the plugin guide (`reelvault.org`, "HTTP routes" and "What is new in 1.7"), the `plugins` and `plugin-template` repositories and the CHANGELOG say so.
9. Core field lists per resource are pinned by `sdk/common/core-fields.contract.test.ts` and described in OpenAPI.

Release conditions and their state:

- Rate-limit review of the new routes: done (see "Limits review").
- CHANGELOG entry for every breaking change: done in the server and SDK changelogs.
- SDK and clients in one release: the SDK 1.7.0 publish and the version bumps in the server, website and app are the release step.
- Measurements: the payload of `GET /metadata?include=state` is in the server CHANGELOG ("Additional measurements"). The time to the first visible shelf on the TV, and `bun run benchmark` suites for the new routes, were not measured.

## Documented exceptions to the resource rule

- Command-style PUT, PATCH and POST routes answer `204`. Two routes keep `{ success }` on purpose: `POST /me/notifications/bulk-update` and `POST /auth/quick-connect/authorize`.

## Limits review

Every one of the 222 mutating routes (`POST`, `PUT`, `PATCH`, `DELETE`) under `src/api/routes` declares its own `rateLimit`, checked by scanning the route files for a missing one. The list of titles reads at most 500 rows a page, so a batch of `metadataIds` with `include=state` is bounded by that page limit. The frozen core fields of the main resources are pinned in `sdk/common/core-fields.contract.test.ts`.
