# Route migration 1.6 to 1.7

**Status:** agreed target. Implemented on branch `api-1.7`: playlists under `/me/playlists`, notifications under `/me/notifications` and `/me/push-devices`, worker `PATCH`, jobs `bulk-delete`, admin sessions, registration invites, plugin routes under `/ext`, admin system reads, maintenance `dryRun` (settings, restore, update), /me/playback-sessions, progress-transfer `dryRun`, admin jobs/operations/`bulk-cancel`, admin password `PUT`, `audit/facets`, operation `report`, media-file `verify`, cast-links, subtitle-providers, libraries (`bulk-scan`, `DELETE scan`, `PUT image`, `sidecar-assets`), calendar (`/calendar`) and popular (`/discover/popular`), downloads (single job, prepare, plan; `bulk-cancel|retry|delete` done; `seasons`, `smart` and `plan` folded into `POST /me/downloads/bulk-create`), and the first slices of title state (rating, watchlist per title and bulk, continue-watching pin, `/me/insights`, `/me/wrapped`, `/me/watched-history/export`, series and media-file preferences, `DELETE /me/watched-history/:historyId`, Next Up rejection and rewatch, `GET /me/series/:metadataId/up-next`, `/progress`, `GET /episodes/:id/neighbors`, `GET /lookup/metadata` and `/lookup/subtitles`, `GET /metadata/filter-options` with `/metadata/statuses` removed), the Identity/profiles group (`/me/profiles`, `PATCH /me/sessions/current`, `/profile-policies`, `/preferences/defaults`, `hasPin`), the Authentication group (`/auth/providers`, `/auth/two-factor/verify`, and sessions, password and two-factor under `/me`) and the System group (`/server`, `/server/capabilities`, `/setup`, `/announcement`, `/me/permissions`, `/me/navigation`; `/bootstrap` and `/capabilities` removed) in the server, SDK, website and app. Also done in the admin area: log files, sidecars, trickplay and derivatives, curation, admin downloads, plugin admin (`PATCH`, grant, call-stats, repositories, catalog, uploads), update install and rollback `dryRun`, database restore `dryRun`, merge and split `dryRun`, and the dashboard composites removed. Still the 1.6 route: the `GET /discover` home view, most title-state routes (playback progress, up-next, preferences, watched-history bulk, statuses), the metadata and catalog read routes, and the cross-cutting work (named schemas for inline route responses, returning the changed resource instead of `{ success }`, frozen core fields, rate-limit review, payload measurements). Rules and reasons: `docs/api-design.md`. Release 1.7.0 is a clean cut: every old route on the left stops existing and nothing aliases it.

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

| Old                                                                                      | New                                                                                                                                                                                       |
| ---------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /me/continue-watching`                                                              | = (`Page`)                                                                                                                                                                                |
| `PUT/DELETE /me/continue-watching/pins/:metadataId`                                      | `PUT/DELETE /me/continue-watching/:metadataId/pin`                                                                                                                                        |
| `DELETE /me/continue-watching/:metadataId`                                               | =                                                                                                                                                                                         |
| `GET /me/playback-progress/:metadataId`, `GET /metadata/:id/progress`                    | `GET /me/playback-progress?metadataId=` (the title aggregate with per-file progress, resolved on the server; not a `Page`); the series aggregate is `GET /me/series/:metadataId/progress` |
| `PUT/DELETE /me/media-files/:id/playback-progress`                                       | `GET/PUT/DELETE /me/playback-progress/:mediaFileId`                                                                                                                                       |
| `GET /me/watchlist`                                                                      | = (`Page`, `ids`)                                                                                                                                                                         |
| `POST /me/watchlist`, `POST /me/watchlist/toggle`                                        | `PUT /me/watchlist/:metadataId` (toggle ✗; the client decides)                                                                                                                            |
| `GET/DELETE /me/watchlist/:metadataId`                                                   | =                                                                                                                                                                                         |
| `DELETE /me/watchlist`                                                                   | = (clears the list; requires `confirm`)                                                                                                                                                   |
| `POST /me/watchlist/bulk`                                                                | `POST /me/watchlist/bulk-create`, `bulk-delete`                                                                                                                                           |
| `GET /me/watchlist/statuses`, `GET /me/watch-statuses`                                   | `GET /metadata?metadataIds=…&include=state`                                                                                                                                               |
| `GET /me/watched-history`, `POST /me/watched-history`                                    | = (filters `metadataId`, `mediaFileId`, `from`, `to`)                                                                                                                                     |
| `GET /metadata/:id/history`, `POST /metadata/:id/history`                                | `GET /me/title-history/:metadataId`, `POST /me/title-history/:metadataId` (caller-owned, so under `/me`; the POST answers 204)                                                            |
| `DELETE /metadata/:id/history/:historyId`                                                | `DELETE /me/watched-history/:historyId`                                                                                                                                                   |
| `DELETE /me/watched-history`                                                             | = (clears the history; requires `confirm`)                                                                                                                                                |
| `POST /me/watch-state/bulk`                                                              | `POST /me/watched-history/bulk-create` (mark watched), `bulk-delete` (mark unwatched; also removes progress), at most 500                                                                 |
| `GET /me/watched-history/:metadataId/watched`                                            | ✗ (`include=state`)                                                                                                                                                                       |
| `GET /me/watched-history/insights`, `/wrapped`                                           | `GET /me/insights`, `GET /me/wrapped`                                                                                                                                                     |
| `GET /me/history/export`                                                                 | `GET /me/watched-history/export`                                                                                                                                                          |
| `GET /me/ratings`                                                                        | =                                                                                                                                                                                         |
| `POST /me/ratings`, `PUT /me/ratings/:metadataId`                                        | `PUT /me/ratings/:metadataId`                                                                                                                                                             |
| `DELETE /me/ratings/:metadataId`                                                         | =                                                                                                                                                                                         |
| `GET /metadata/:id/up-next`                                                              | `GET /me/series/:metadataId/up-next`                                                                                                                                                      |
| `GET/PUT /me/next-up/rules`                                                              | =                                                                                                                                                                                         |
| `PUT/DELETE /me/next-up/rejections/:id`, `/rewatch/:id`                                  | `PATCH /me/series/:metadataId/preferences` (fields `nextUp.rejected`, `nextUp.rewatch`)                                                                                                   |
| `GET/PUT /me/series-preferences/:id` and `/order`, `/subtitle-delay`                     | `GET/PATCH /me/series/:metadataId/preferences` (fields `specialsPolicy`, `order`, `subtitleDelayMs`)                                                                                      |
| `GET /me/stream-prefs/:mediaFileId`, `GET/PUT/DELETE /me/media-files/:id/subtitle-delay` | `GET/PATCH /me/media-files/:mediaFileId/preferences` (field `subtitleDelayMs`; track selection is read-only)                                                                              |
| `GET /me/playback-suggestions`, `/:metadataId`                                           | = (without watchlist flags)                                                                                                                                                               |
| `GET /metadata/:id/episodes/:eid/neighbors`                                              | `GET /episodes/:id/neighbors?order=`                                                                                                                                                      |

## Content that belongs to the caller

| Old                                                                                     | New                                                                                                                                     |
| --------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `GET/POST /playlists`, `PATCH/DELETE /playlists/:id`                                    | `GET/POST /me/playlists`, **NEW** `GET /me/playlists/:id`, `PATCH/DELETE`                                                               |
| `GET/POST /playlists/:id/items`, `DELETE .../items/:itemId`, `PUT .../items/order`      | the same under `/me/playlists/:id/items`                                                                                                |
| `GET /notifications`, `GET /notifications/page`                                         | `GET /me/notifications` (`Page`; `/page` ✗)                                                                                             |
| `GET /notifications/unread-count`                                                       | ✗ (`GET /me/notifications?read=false`, read `total`)                                                                                    |
| `PATCH /notifications` (mark all read)                                                  | `POST /me/notifications/bulk-update` `{ ids \| all, patch: { read: true } }`                                                            |
| `PATCH/DELETE /notifications/:id`                                                       | `PATCH/DELETE /me/notifications/:id`                                                                                                    |
| `POST /notifications/delete`                                                            | `POST /me/notifications/bulk-delete`                                                                                                    |
| `POST/GET /notifications/devices`, `DELETE .../:id`                                     | `POST/GET /me/push-devices`, `DELETE /me/push-devices/:id`                                                                              |
| `GET /downloads`                                                                        | `GET /me/downloads` (`Page`)                                                                                                            |
| `GET /downloads/:id/status`                                                             | `GET /me/downloads/:id` (`404` instead of `null`)                                                                                       |
| `GET /downloads/:id/file`, `POST .../cancel`, `.../retry`, `DELETE /:id`, `PUT .../pin` | the same under `/me/downloads/:id`                                                                                                      |
| `POST /downloads/prepare`                                                               | `POST /me/downloads` `{ mediaFileId }`                                                                                                  |
| `POST /downloads/seasons`, `POST /downloads/smart`                                      | ✗ → `POST /me/downloads/bulk-create` `{ mediaFileIds[], force? }`; the client takes ids from `GET /episodes?seasonId=` or from the plan |
| `GET /downloads/smart/:metadataId/plan`                                                 | `GET /me/downloads/plan?metadataId=&count=`                                                                                             |
| `POST /downloads/bulk`                                                                  | `POST /me/downloads/bulk-cancel`, `bulk-retry`, `bulk-delete` (at most 50)                                                              |
| `GET /downloads/auto-delete/preview`                                                    | `GET /me/downloads/auto-delete/preview`                                                                                                 |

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
| `POST /metadata/:id/refresh-images`, `POST /metadata/bulk-refresh-images`               | `POST /metadata/:id/refresh` `{ scope: "all" \| "images" }`, `POST /metadata/bulk-refresh`                           |
| `POST /admin/refresh-metadata`                                                          | ✗ (= `POST /metadata/:id/refresh`)                                                                                   |
| `POST /metadata/:id/rematch`                                                            | =                                                                                                                    |
| `POST /metadata/:id/providers`                                                          | `POST /metadata/:id/provider-links`                                                                                  |
| `GET /metadata/:id/images/options`, `POST .../images/select`, `POST .../images/upload`  | `GET /metadata/:id/image-candidates`, `PUT /metadata/:id/images/:kind` (JSON selects a candidate, multipart uploads) |
| `GET /metadata/:id/similar`                                                             | =                                                                                                                    |
| `POST /metadata/:id/merge` (public), `POST /admin/metadata/:id/merge/preview`, `/merge` | `POST /metadata/:id/merge` `{ dryRun }` (admin role)                                                                 |
| `POST /admin/metadata/:id/split/preview`, `/split`                                      | `POST /metadata/:id/split` `{ dryRun }`                                                                              |
| `DELETE /admin/metadata/orphans`                                                        | `POST /metadata/bulk-delete` `{ orphaned: true, dryRun }`                                                            |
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

| Old                                                                              | New                                                                      |
| -------------------------------------------------------------------------------- | ------------------------------------------------------------------------ |
| `GET/POST /libraries`, `GET/PATCH/DELETE /libraries/:id`, `PUT /libraries/order` | = (`include=actions,scan,health,paths`)                                  |
| `GET /libraries/scan-progress`                                                   | ✗ (`GET /libraries?include=scan`)                                        |
| `GET /libraries/health`                                                          | ✗ (`GET /libraries?include=health`); **NEW** `GET /libraries/:id/health` |
| `POST /libraries/scan`                                                           | `POST /libraries/bulk-scan` `{ ids \| all }`                             |
| `POST /libraries/:id/scan`                                                       | `POST /libraries/:id/scan` (`202`)                                       |
| `POST /libraries/:id/scan/cancel`                                                | `DELETE /libraries/:id/scan`                                             |
| **NEW**                                                                          | `GET /libraries/:id/scan` (progress of the current scan)                 |
| `POST /libraries/:id/paths/:pathId/scan`                                         | =                                                                        |
| `POST/DELETE /libraries/:id/image`                                               | `PUT/DELETE /libraries/:id/image`                                        |
| `GET/PUT/DELETE /libraries/:id/icon`                                             | =                                                                        |
| `GET /libraries/:id/metadata-sidecars/assets`                                    | `GET /libraries/:id/sidecar-assets` (`Page`)                             |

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
| **NEW**                                                                                                          | `GET /media-files/:id/segments`, `POST/DELETE /media-files/:id/trickplay`                                     |
| `GET /playback-sessions/view/:mediaFileId`                                                                       | ✗                                                                                                             |
| `POST /playback-sessions`                                                                                        | = (creates a session)                                                                                         |
| `GET /playback-sessions/mine`                                                                                    | `GET /me/playback-sessions`                                                                                   |
| `DELETE /playback-sessions/mine`                                                                                 | `POST /me/playback-sessions/bulk-delete` `{ all: true }`                                                      |
| **NEW**                                                                                                          | `GET /playback-sessions/:id` (`include=transcode,diagnostics`), `GET /me/playback-limits`                     |
| `POST /playback-sessions/:id/switch`                                                                             | `PATCH /playback-sessions/:id` (track or quality change; confirm in code whether it is a state change)        |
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
| `GET /plugins`, `GET /plugins/:id`                                                    | =                      |
| `GET /plugins/ui/manifest`, `/plugins/ui/:id/*`                                       | =                      |
| `GET/POST/PUT/PATCH/DELETE /plugins/:id` and `/plugins/:id/*` (plugin-defined routes) | `ANY /ext/:pluginId/*` |

## Administration: accounts and access

| Old                                                                                                | New                                                                                              |
| -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------ |
| `GET/POST /admin/users`, `GET/PATCH/DELETE /admin/users/:id`                                       | =                                                                                                |
| `GET /admin/users/:id/full`                                                                        | ✗ (`GET /admin/users/:id?include=profiles`)                                                      |
| `GET /admin/users/:id/sessions`, `DELETE .../sessions/:sid`                                        | `GET /admin/sessions?userId=`, `DELETE /admin/sessions/:id`                                      |
| `POST /admin/users/sessions/revoke`                                                                | `POST /admin/sessions/bulk-revoke` (`dryRun`, at most 100 users)                                 |
| `GET/POST /admin/users/:uid/profiles`, `PATCH/DELETE .../profiles/:pid`                            | =                                                                                                |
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
| `POST /admin/workers/purge-history`                                                                | `POST /admin/jobs/bulk-delete` and `POST /admin/operations/bulk-delete` (`{ status, olderThan, dryRun }`)                                                                    |
| `GET /admin/workers/jobs`, `/jobs/:id`, `POST .../cancel`, `.../retry`                             | `GET /admin/jobs`, `GET /admin/jobs/:id`, `POST /admin/jobs/:id/cancel`, `/retry`                                                                                            |
| `GET /admin/workers/operations`, `GET .../:id`, `POST .../:id/cancel`, `.../resume`                | `GET /admin/operations`, `GET /admin/operations/:id`, `POST .../cancel`, `.../resume`                                                                                        |
| `GET /admin/workers/operations/:id/jobs`                                                           | ✗ (`GET /admin/jobs?operationId=`)                                                                                                                                           |
| `POST /admin/workers/operations/cancel-all`                                                        | `POST /admin/operations/bulk-cancel`                                                                                                                                         |
| `GET /admin/maintenance/status/:operationId`                                                       | ✗ (`GET /admin/operations/:id`)                                                                                                                                              |
| `GET /admin/trickplay/operations/:id/report`                                                       | `GET /admin/operations/:id/report`                                                                                                                                           |
| `GET /admin/live-activity`, `/history`, `/:sessionId/log`, `DELETE /:sessionId`, `POST /terminate` | `GET /admin/playback-sessions` (filter `status`), `GET /admin/playback-sessions/:id/log`, `DELETE /admin/playback-sessions/:id`, `POST /admin/playback-sessions/bulk-delete` |

## Administration: system, data, plugins, updates

| Old                                                                                            | New                                                                                                                       |
| ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| `GET /admin/settings`, `PATCH /admin/settings`, `GET /admin/settings/export`                   | =                                                                                                                         |
| `POST /admin/settings/import/preview`, `/import`                                               | `POST /admin/settings/import` `{ dryRun }`                                                                                |
| `POST /admin/settings/reset/preview`, `/reset`                                                 | `POST /admin/settings/reset` `{ dryRun }`                                                                                 |
| `GET /admin/stats`                                                                             | `GET /admin/system`                                                                                                       |
| `GET /admin/resources`, `/resources/export`                                                    | `GET /admin/system/resources`, `/export`                                                                                  |
| `GET /admin/cache-stats`                                                                       | `GET /admin/system/caches`                                                                                                |
| `POST /admin/image-cache/purge`                                                                | `DELETE /admin/system/caches/images`                                                                                      |
| `GET /admin/processes`                                                                         | `GET /admin/system/processes`                                                                                             |
| `GET /admin/ffmpeg-capabilities`, `POST .../refresh`                                           | `GET /admin/system/ffmpeg`, `POST /admin/system/ffmpeg/refresh`                                                           |
| `GET /admin/network/remote-access`                                                             | `GET /admin/system/remote-access`                                                                                         |
| `GET /admin/pre-major-checklist`                                                               | `GET /admin/system/upgrade-readiness`                                                                                     |
| `GET /admin/diagnostics`                                                                       | `GET /admin/system/diagnostics`                                                                                           |
| `GET /admin/dashboard`, `/dashboard-view`                                                      | ✗                                                                                                                         |
| `GET /admin/analytics`                                                                         | =                                                                                                                         |
| `GET/PATCH /admin/notification-webhook`                                                        | =                                                                                                                         |
| `GET /admin/filesystem/browse`                                                                 | `GET /admin/directories?path=`                                                                                            |
| `GET /admin/sidecars/orphans`, `/orphans/export`                                               | =                                                                                                                         |
| `DELETE /admin/sidecars/orphans`, `POST .../orphans/move`                                      | `POST /admin/sidecars/orphans/bulk-delete`, `bulk-move`                                                                   |
| `POST /admin/sidecars/rebuild/dry-run`, `/rebuild`, `/save`                                    | `POST /admin/sidecars/rebuild` `{ libraryId \| metadataIds, dryRun }` (`save` ✗)                                          |
| `GET /admin/logs/files`, `/logs/download`, `DELETE /admin/logs`                                | `GET /admin/log-files`, `GET /admin/log-files/:name`, `DELETE /admin/log-files/:name`                                     |
| `GET /admin/logs` (entries), `GET /admin/logs/bundle`                                          | `GET /admin/logs` (`Page`), `GET /admin/log-files/bundle`                                                                 |
| `DELETE /admin/logs/cleanup`                                                                   | `POST /admin/log-files/bulk-delete` `{ olderThanDays, dryRun }`                                                           |
| `GET/POST /admin/database/backups`, `POST .../backups/upload`, `DELETE .../:name`              | `GET/POST /admin/database/backups` (multipart uploads), `DELETE .../:name`                                                |
| `GET /admin/database/backups/:name/download`                                                   | `GET /admin/database/backups/:name/file`                                                                                  |
| `GET /admin/database/migrations`, `/integrity`, `POST /optimize`                               | =                                                                                                                         |
| `POST /admin/database/restore/preview`, `/restore`                                             | `POST /admin/database/restore` `{ dryRun }`                                                                               |
| `GET /admin/backups/targets`, `POST .../:id/test`, `POST .../:id/run`                          | `GET /admin/backup-targets`, `POST /admin/backup-targets/:id/test`, `/run`                                                |
| `GET /admin/trickplay/stats`, `/artifacts/stats`                                               | `GET /admin/trickplay`, `GET /admin/trickplay/artifacts`                                                                  |
| `POST /admin/trickplay/generate/:id`, `DELETE /admin/trickplay/media/:id`                      | `POST/DELETE /media-files/:id/trickplay`                                                                                  |
| `POST /admin/trickplay/generate-all`, `/regenerate`                                            | `POST /admin/trickplay/bulk-generate` `{ mediaFileIds \| libraryId \| metadataId \| seasonId \| missing, force, dryRun }` |
| `POST /admin/trickplay/media/delete`                                                           | `POST /admin/trickplay/bulk-delete` (at most 500)                                                                         |
| `GET /admin/derivatives/summary`                                                               | `GET /admin/derivatives`                                                                                                  |
| `POST /admin/derivatives/trickplay/migrate`                                                    | = (`dryRun`)                                                                                                              |
| `POST /admin/derivatives/trickplay/orphans`                                                    | `GET /admin/derivatives/trickplay/orphans`, `POST .../orphans/bulk-delete`                                                |
| `GET /admin/downloads/jobs`, `DELETE .../jobs/:id`, `GET /admin/downloads/auto-delete/preview` | `GET /admin/downloads`, `DELETE /admin/downloads/:id`, `GET /admin/downloads/auto-delete/preview`                         |
| `GET/POST /admin/curation/findings*`, `/import`, `/block`, `/audit`, `/decode-check`           | = (list-taking `match` and `ignore` become `bulk-*`)                                                                      |
| `GET /admin/update/status`, `POST .../check`, `.../cancel`, `GET .../history`                  | `GET /admin/update`, `POST /admin/update/check`, `POST /admin/update/cancel`, `GET /admin/update/history`                 |
| `POST /admin/update/install/preview`, `/install`, `/install-all/preview`, `/install-all`       | `POST /admin/update/install` `{ target: "server" \| "web" \| "all", dryRun }`                                             |
| `POST /admin/update/rollback/preview`, `/rollback`                                             | `POST /admin/update/rollback` `{ dryRun }`                                                                                |
| `GET /admin/plugins`, `GET /admin/plugins/:id`, `GET .../contributions`                        | = (`include=contributions,config,grant`; the `contributions` route stays for parity)                                      |
| `POST /admin/plugins/reload`                                                                   | `POST /admin/plugins/bulk-reload`                                                                                         |
| `POST /admin/plugins/:id/reload`                                                               | =                                                                                                                         |
| `POST /admin/plugins/:id/enable`, `/disable`, `PUT .../pin`                                    | `PATCH /admin/plugins/:id` `{ enabled?, pinned? }`                                                                        |
| `POST /admin/plugins/bulk`                                                                     | `POST /admin/plugins/bulk-update` `{ ids, patch }`                                                                        |
| `GET/PUT/DELETE /admin/plugins/:id/ui`                                                         | =                                                                                                                         |
| `GET /admin/plugins/:id/grant`, `POST .../grant/approve`, `/revoke`                            | `GET/PUT /admin/plugins/:id/grant` `{ approved }`                                                                         |
| `PUT /admin/plugins/:id/csp`                                                                   | =                                                                                                                         |
| `GET/PUT /admin/plugins/:id/config`, `POST .../config/reset`                                   | `GET/PUT/DELETE /admin/plugins/:id/config` (`DELETE` resets)                                                              |
| `GET .../config/export`, `POST .../config/import`                                              | =                                                                                                                         |
| `GET /admin/plugins/operations/stats`, `POST .../operations/:id/reset`                         | `GET /admin/plugins/call-stats`, `DELETE /admin/plugins/:id/call-stats`                                                   |
| `GET/POST /admin/plugins/repositories`, `PATCH/DELETE .../:id`, `POST .../:id/refresh`         | `/admin/plugin-repositories` with the same structure                                                                      |
| `GET /admin/plugins/catalog`, `POST .../catalog/install`                                       | `GET /admin/plugin-catalog`, `POST /admin/plugins` `{ source: { catalogId } }`                                            |
| `POST /admin/plugins/validate`, `POST /admin/plugins/install-upload`                           | `POST /admin/plugins/uploads/validate`, `POST /admin/plugins/uploads` (multipart)                                                                   |
| `POST /admin/plugins/:id/uninstall`                                                            | `DELETE /admin/plugins/:id`                                                                                               |

## To confirm in code during implementation

These follow from the rules and need no product decision:

1. **Confirmed (code, 2026-12-11):** `GET /catalog/filter-options` and `GET /metadata/facets` differ. `filter-options` is a global list of values with title counts and no profile or filter scope; `facets` is profile-aware, scoped by the active filters and reports `exhaustive`. Both stay: `GET /metadata/filter-options` (values) and `GET /metadata/facets` (counts). Open point: `filter-options` ignores the profile policy, so a restricted profile can be offered values that exist only on excluded titles; decide during the gap audit whether to scope it.
2. **Confirmed:** `switch` creates a replacement session with a new id (`replacedSessionId`), a new playlist URL and slot accounting. It is not an attribute change, so it stays an action: `POST /playback-sessions/:id/switch`.
3. **Confirmed:** both take lists (up to 50 paths) and `match` already has `dryRun`. They become `POST /admin/curation/findings/bulk-match` and `bulk-ignore` with the bulk response shape.
4. **Confirmed:** it already queues an operation and answers `202` with `operationId`. It is not a `DELETE` of a resource; it becomes an action that returns `202` + `Location` to `/admin/operations/:id`.
5. **Confirmed:** same `AnnouncementSchema`; the admin read only also returns an inactive announcement. One resource `GET /announcement` (public: active only; admin: the stored one with its `active` flag) with role-checked writes.
6. Whether clients exist outside the `app`, `website` and `sdk` repositories.
7. `GET /me/series/:id/...` takes the `metadataId` of a series; for a film it answers `404`.
8. Renaming plugin routes to `/ext/:pluginId/*` changes the contract for plugin authors: the plugin guide and the CHANGELOG say so.
9. Core field lists per resource are fixed in OpenAPI after the gap audit (`docs/api-design.md`, "SDK and types").

Release conditions: a rate-limit review of the new routes (loading a screen from several requests must not return `429`), the CHANGELOG entry listing every breaking change, SDK and clients in one release, and before-and-after measurements (payload bytes, time to the first visible shelf on the TV).

## Documented exceptions to the resource rule

- Command-style PUT, PATCH and POST routes answer `204`. Two routes keep `{ success }` on purpose: `POST /me/notifications/bulk-update` and `POST /auth/quick-connect/authorize`.

## Limits review

Every one of the 222 mutating routes (`POST`, `PUT`, `PATCH`, `DELETE`) under `src/api/routes` declares its own `rateLimit`, checked by scanning the route files for a missing one. The list of titles reads at most 500 rows a page, so a batch of `metadataIds` with `include=state` is bounded by that page limit. The frozen core fields of the main resources are pinned in `sdk/common/core-fields.contract.test.ts`.
