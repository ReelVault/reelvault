# v1.7.0

### Features

- **Plugins can opt into a Worker-hosted runtime** - a plugin whose manifest declares `isolation: "worker"` runs in its own killable Worker while the `plugins.isolation` setting allows the opt-in (the default; `in-process` forces every plugin back into the server process), the plugin status reports the hosting mode, and the metrics expose worker-hosted plugin counts and terminated Workers.
- **Plugin status shows reload pressure** - each plugin row now carries how many times it was reloaded since the server started and a server-owned hint that a restart is recommended, because every reload keeps another copy of the plugin's code in memory until the process restarts.
- **Updates link their pre-update backup and survive interrupted swaps** - each server update and rollback history entry, the rollback preview and the rollback point metadata now carry the pre-update database backup name, plus the previous API contract/schema version and any installed plugins that would require a newer server; rollback still never restores the database automatically. An interrupted POSIX application swap is recovered from the previous files at the next boot, and history no longer marks a rolled-back install as failed.
- **Plugin installs and restrictions are enforced consistently** - catalog installs verify the downloaded package's manifest id, version and checksum against the catalog entry before installing; declared hosts, quotas, dependencies, conflicts, service contracts and UI manifest content are part of v2 consent, and hosts/quotas now apply whenever declared even on v1 manifests; HTTP quotas count redirect hops. The plugin runtime mirror no longer copies the root `config.json` secret file, and its copy fallback preserves file modes.
- **Plugin UI assets are hard to misuse as documents** - HTML files and extension-less SPA fallbacks are no longer served, hiding a plugin's whole interface also stops serving its assets, and asset responses deny framing with a sandboxed script-free CSP while still serving ESM bundles and SVG images.
- **Plugins can refuse account deletion** - a plugin's `beforeUserDelete` hook runs before an account and its profiles are removed, with a read-only candidate carrying the account and every profile the cascade deletes, and a refusal stops the deletion.
- **The server archive ships an offline rollback** - when an update does not start, `rollback.sh` beside `start.sh` puts the previous server, web and runtime files back without a running server, and leaves the data folder untouched.
- **Plugin route handlers know the caller's display name** — authenticated plugin routes receive the account's `name` and the active profile's `name` as `profileName`, while public routes keep the anonymous `{ id: "", role: "public" }` identity.
- **Playback decisions expose the server's resume target and preferred file** — smart-play suggestions and playback progress items now carry `resumePositionSeconds` (computed once from the completion, near-end and compatible-version rules), and episode reads carry `preferredMediaFileId` whenever their media files are resolved (default file, else newest); 1.6 compatibility responses are unchanged.
- **The server reports the 1.7 contract from the SDK's contract version** — `GET /server` answers `apiContractVersion` `1.7.0` (the SDK's `API_CONTRACT_VERSION` constant) with `minWebVersion` `1.6.0`, while `/health` and `/health/ready` keep reporting the oldest contract the compat layer still answers (`1.6.0`).
- **Plugin jobs and scheduled tasks share one server-owned identity model** — `host.jobs.register` returns a registration handle with server-assigned job and trigger ids and bound enqueue helpers; triggers may omit ids, jobs and tasks share one worker namespace with collisions refused before activation, scheduled tasks count in the plugin's job status, and handler results are stored as job results rather than operation ids; an enqueue deduplicated by `dedupeKey` returns the active job's own id and operation id, and a batch answers handles in input order. The legacy `host.tasks.register` adapter keeps existing plugins working.
- **Seasonal looks from plugins** - A plugin can ship holiday events with a date range; the interface manifest carries only the ones running today, and administrators can switch each event, or parts of it such as falling snow, off. A plugin's `seasonalEventOverrideField` names a configuration field whose chosen event is offered every day (or `none` hides them all), so a look can be previewed outside its dates, and decorations can also target the user/admin sidebars and the footer.
- **The watchlist is the default playlist** - Every profile now has one system default list among its playlists, always present and never deletable, and saved titles live there. Existing watchlists are copied over on upgrade, each list can remove watched titles on its own toggle, and the old watchlist routes keep working for 1.6 clients.
- **A second server instance refuses to start** - Starting ReelVault while another instance is already running now fails immediately, naming the running process, instead of opening the same database and logs. A lock left behind by a crashed process is taken over automatically on the next start.
- **A profile is core by default** - `GET /me/profiles/:id` returns the profile row and adds each related part only when `include` asks for it.
- **A user is core by default** - `GET /admin/users/:id` returns the user row and adds its profiles only when `include` asks for them.
- **A plugin is core by default** - `GET /plugins/:id` returns the plugin row and adds each related part only when `include` asks for it.
- **Plugins can see the host contract they run under** - A plugin's setup now receives the newest plugin format version this server supports and the list of capabilities it implements, so a plugin can adapt to the server it runs on instead of discovering missing support by failing.
- **A library is core by default** - `GET /libraries/:id` returns the library row and adds its actions, scan, health or paths only when `include` asks for them.
- **The library list is core by default** - `GET /libraries` returns each library row and adds its actions, scan, health or paths only when `include` asks for them.
- **The library scan and health reads are includes** - the global scan-progress and health routes are gone; `GET /libraries?include=scan,health` and `GET /libraries/:id?include=health` answer the same data, and the old paths stay served for 1.6 clients.
- **A media file is core by default** - `GET /media-files/:id` and each `GET /media-files` row return the file row and add its streams, artifacts, chapters, state or actions only when `include` asks for them.
- **A collection is core by default** - `GET /collections/:id` returns the collection row and adds each related part only when `include` asks for it.
- **A season is core by default** - `GET /seasons/:id` returns the season row and adds each related part only when `include` asks for it.
- **A season can carry its watch progress** - `GET /seasons` and `GET /seasons/:id` add each season's `progress` (the watched and total countable episodes, with the percent null when none) only when `include=progress` is asked for.
- **A title is core by default** - `GET /metadata/:id` returns the core row and each relation only when its `include` value asks for it, from watch state and actions to images, genres, companies, keywords, cast, collection, seasons, media files, similar titles and external ids.
- **An episode is core by default** - `GET /episodes/:id` returns the episode row and adds its media files, watch state or actions only when `include` asks for them.
- **A person is core by default** - `GET /people/:id` returns the person row and adds the image only when `include` asks for it.
- **A library scan reports from start to finish** - `library:scan:started` and `library:scan:progress` join the completion event, so the libraries page updates instead of polling. Administrators also see playback sessions start and end over the socket.
- **Operations and failed jobs report over the socket** - `worker:operation:created` and `worker:job:failed` let the admin pages update instead of polling.
- **Downloads report over the socket** - `download:progress` and `download:updated` carry the job id, whole percent and state, so a client stops polling the list.
- **The downloads list projects its rows** - `GET /me/downloads` accepts `fields`, so a client asks for just the columns it shows; without it the page is unchanged.
- **The title playback progress projects its fields** - `GET /me/playback-progress` accepts `fields`, so a client asks for just the progress keys it shows; without it the aggregate is unchanged.
- **One download job projects its fields** - `GET /me/downloads/:jobId` accepts `fields`, so a client asks for just the job columns it shows; without it the job is unchanged.
- **The title list is core by default** - `GET /metadata` returns the core row and adds images, genres, state or actions only when `include` asks for them.
- **The people list is core by default** - `GET /people` returns each person row and adds the image only when `include` asks for it.
- **The watched history is core by default** - `GET /me/watched-history` returns the history row and adds its metadata, episode, season or backdrop only when `include` asks for them.
- **Playback commands are a session action** - `POST /playback-sessions/:id/commands` replaces `/events/playback-sessions/:id/command`, and the old path stays served for 1.6 clients.
- **A title refresh is one queued action** - `POST /metadata/:id/refresh` takes `scope: all | images` and answers the queued operation, replacing the image-only and admin refresh routes. Overlapping refreshes of one title run one at a time, and a wider scope requested while one is running still runs afterwards.
- **A catalog refresh takes a scope** - `POST /people/:id/refresh` and `POST /episodes/:id/refresh` take `{ scope: all | images }`, replacing `/refresh-image`, and the old paths stay served for 1.6 clients.
- **The title progress is core by default** - `GET /me/playback-progress` returns the status and counts and adds the per-file or per-episode progress only when `include` asks for them.
- **The downloads list is core by default** - `GET /me/downloads` returns the job row and adds its pin and display fields only when `include=display` asks for them.
- **Announcement writes are one upsert** - `PUT /admin/announcement` creates or patches the banner, replacing `POST`, and the old path stays served for 1.6 clients.
- **A full media refresh is one bulk call** - `POST /media-files/bulk-refresh` takes `{ ids }` or `{ all: true }`, replacing `POST /media-files/refresh`, and the old path stays served for 1.6 clients.
- **Timeline markers are a top-level resource** - `GET /markers`, `GET /markers/export` and `POST /markers/import` replace their `/media-files` sub-paths, which stay served for 1.6 clients.
- **Provider writes are top-level** - `PATCH /providers/:id` and `PUT /providers/order` replace their `/admin/providers` paths, which stay served for 1.6 clients.
- **The provider list is one read** - `GET /providers` carries each provider's priority and enabled flag, replacing `GET /providers/configurations`, and the `/admin/providers` read folds into it too.
- **A backup upload is one backups call** - `POST /admin/database/backups` takes the multipart `file`, replacing `/admin/database/backups/upload`, which stays served for 1.6 clients.
- **Trickplay routes live on the media file** - `POST/DELETE /media-files/:id/trickplay` replace `/admin/trickplay/generate/:id` and `/admin/trickplay/media/:id`, which stay served for 1.6 clients.
- **A worker can be read by id** - `GET /admin/workers/:id` answers one registered worker's queue statistics, schedule and last execution state, and an unknown id is a 404.
- **Profile policies are one top-level family** - `/profile-policies` serves the reads to any signed-in caller and the writes to admins, replacing `/admin/profile-policies` and its sub-paths, which stay served for 1.6 clients.
- **Media-file preferences carry the track selection** - `MediaFilePreferences` adds the read-only `audioLanguage` and `subtitleLanguage`, replacing `GET /me/stream-prefs/:mediaFileId`, which stays served for 1.6 clients.
- **Collection writes are top-level** - `PATCH /collections/:id` and `PUT /collections/:id/order` replace their `/admin/collections` paths, which stay served for 1.6 clients.
- **A title split is one metadata route** - `POST /metadata/:id/split` takes `{ mode, pathPrefix?, dryRun }`, replacing `/admin/metadata/:id/split` and its preview, which stay served for 1.6 clients.
- **A title merge is one metadata route** - `POST /metadata/:id/merge` takes `{ sourceIds, dryRun? }`, replacing `/admin/metadata/:id/merge` and its preview, which stay served for 1.6 clients.
- **One subtitles write** - `POST /subtitles` takes a JSON create body, a multipart upload or a provider download body, replacing `/subtitles/upload` and `/subtitles/providers/:id/download`, which stay served for 1.6 clients.
- **Provider linking is a provider link** - `POST /metadata/:id/provider-links` replaces `/metadata/:id/providers`, which stays served for 1.6 clients.
- **Artwork is set per kind** - `PUT /metadata/:id/images/:kind` selects a candidate (JSON) or uploads a file (multipart), replacing the select and upload routes, and `GET /metadata/:id/image-candidates` replaces the options read.
- **The download plan has its own read** - `GET /me/downloads/plan?metadataId=&count=` returns the next-episodes plan without queueing, replacing the 1.6 smart-plan route, which stays served for 1.6 clients.
- **More title relations ride on include** - `GET /metadata/:id` adds `crew`, `rating` and the raw `collections` list only when their `include` names are asked for; the list stays core.
- **A download job carries its pin** - `GET /me/downloads/:id` answers the profile's `pinned` flag, which the list still sends only with `include=display`.
- **Media-file stream counts answer by id** - a `fields` projection naming `audioStreamCount` or `subtitleCount` rides the by-id row without the stream rows.
- **Library relations follow an explicit projection** - `GET /libraries` and `/libraries/:id` keep the values a `fields` projection names instead of always dropping them.
- **Episodes answer their artwork** - `include=images` adds the episode's thumbnail.
- **The metadata list can carry ratings** - `include=rating` adds each row's provider rating, off by default.
- **A session's display fields ride an include** - `GET /me/playback-sessions` answers the summary by default and adds the title id, release date, bit rate and episode fields with `include=display`.
- **The playback view's episode carries its media files** - the `episode` section answers `EpisodeWithRelations` instead of the core row.
- **The episode list takes includes** - `GET /episodes` accepts `images`, `state`, `mediaFiles` and `actions` like the by-id read, resolving a whole page's artwork and watch state in one batch each, and its rows are core by default.
- **A collection detail can carry its providers and member count** - `include=providers` and `include=metadataCount` add them to `GET /collections/:id`, and the list keeps answering them as before.
- **A title by id carries its new-content call-outs** - `newContent` and `latestMediaCreatedAt` ride the by-id row as they do the list.
- **A title answers its runtime** - the core row carries `runtimeSeconds`, the denormalized runtime the filters and sorting already use.
- **Discover rows answer ratings on request** - `include=rating` is accepted by the discover lists, like the metadata list.
- **A session read answers the heartbeat interval** - `GET /playback-sessions/:id` carries `heartbeatIntervalMs`, as creation does.
- **Subtitles carry their content url** - each subtitle row links `GET /subtitles/:id/content`.
- **A projected media file count loads the stats** - `fields=mediaFileCount` no longer answers a constant zero.
- **Popular answers ratings on request** - `include=rating` loads the rating on the Top-10 cards instead of being a silent no-op.
- **A download detail answers its title fields on request** - `GET /me/downloads/:id` takes `include=display` for the title and episode fields; its pin is core.
- **The discover lists are core by default** - their rows carry the title core and add images, genres or state only when `include` asks for them.
- **Transcode progress arrives over the socket** - `playback:transcode:progress` carries the same payload as the REST read, so the player stops polling.
- **Notification types are one read** - `notifications.getTypes` returns the distinct types of the caller's notifications instead of paging the list.
- **Notification delivery survives a restart** - Push, webhook, digest and quiet-hours deliveries are queued in the database with the notification and retried with backoff when a send fails, instead of being lost when the server stops or a request fails. A delivery that still fails after five attempts stays marked as failed and can be replayed.
- **The watchlist reports its per-type totals** - `GET /me/watchlist` carries `counts` with the movie and show totals of the filtered list.
- **A playback session reports its media duration** - `PlaybackSessionSummary` carries nullable `durationSeconds` next to the position.
- **A playback session is read as a resource** - `GET /playback-sessions/:id` returns the stored session and adds transcode progress or diagnostics with `include`.
- **The playback view is sectioned** - only the file, its title and the effective preferences are returned by default, and each other part (markers, subtitles, chapters, segments, progress, next episode, actions) is requested with `include`.
- **Filter options can be read by group** - `GET /metadata/filter-options` accepts `groups` and returns only the requested blocks.
- **Discover and similar feeds can return only some image kinds** - `imageTypes` keeps only the requested kinds in each poster's `images`, like the title list.
- **Discover and similar lists carry the caller's state** — the discover lists and similar titles accept `include=state`, the popular list also accepts `fields`, and each row can carry the profile's watchlist flag, watch status and progress percent.
- **A hydrated watchlist projects its cards** — `GET /me/watchlist?hydrate=true&fields=` keeps only the requested card fields while the watchlist row stays complete.
- **Title lists can return only some image kinds** — `GET /metadata?imageTypes=poster` (or `poster,logo`) keeps only those kinds in `images`, so a poster grid does not receive every backdrop and logo. An unknown kind is a 400.
- **A playlist can return its titles' cards** — `GET /me/playlists/:id/items?include=metadata` adds each item's title card, `fields` projects it and `include=metadata,state` adds the watch state, so a client no longer asks for the cards separately.
- **A title carries the caller's state** — `GET /metadata/:id` accepts `include=state` and adds the profile's watchlist flag, watch status and progress percent.
- **A title reports the actions the caller may run** — `GET /metadata/:id` accepts `include=actions` and adds the play/download decisions.
- **A rating can carry its title card** - `GET /me/ratings` accepts `include=metadata` and embeds the title, projected by `fields`.

- **Every catalog list can be read past 10,000 rows** — genres, keywords, companies, collections, people, seasons and episodes answer `nextCursor` and accept `cursor`, so a large catalog no longer stops at the offset ceiling.
- **1.6 clients keep working** — the server still answers the 1.6 paths the released mobile and TV app calls, so that app works until its update is installed. The answers carry `Deprecation: true`, and the routes are hidden from the API description and the SDK.
- **The details view is a 1.6 compatibility route** — `GET /metadata/:id/details-view` leaves the 1.7 router and the SDK, and the compatibility layer keeps answering it for 1.6 clients with a `Deprecation` header.
- **The playback view is a 1.6 compatibility route** — `GET /playback-sessions/view/:mediaFileId` leaves the 1.7 router, OpenAPI and SDK; the compatibility layer keeps answering it for 1.6 clients with a `Deprecation` header, while 1.7 clients read the file, title, episode, markers, subtitles, progress, next episode and preferences as separate resources.
- **The full admin user read is the user with profiles** - `GET /admin/users/:id/full` is gone and `GET /admin/users/:id?include=profiles` replaces it; 1.6 clients keep the old path through the compatibility layer.
- **Filter options moved and statuses folded in** — `GET /metadata/filter-options` replaces `GET /catalog/filter-options`, and `GET /metadata/statuses` is gone: the distinct statuses are the `statuses` values of the filter options.
- **External searches live under `/lookup`** — `GET /lookup/metadata?type=&q=&year=&providerId=&externalId=` replaces `POST /providers/search`, and `GET /lookup/subtitles?mediaFileId=&language=` replaces `POST /subtitles/search` (`language` is one code or a comma-separated list).
- **Series progress and episode neighbors moved** — `GET /me/series/:metadataId/progress` replaces `GET /metadata/:id/progress`, and `GET /episodes/:episodeId/neighbors` replaces `GET /metadata/:id/episodes/:episodeId/neighbors`; the responses are unchanged.
- **Up-next is a series view of the caller** — `GET /me/series/:metadataId/up-next` replaces `GET /metadata/:id/up-next`; the response and the 3–5 `limit` window are unchanged.
- **Next Up choices are series preferences** — `PATCH /me/series/:metadataId/preferences` takes `nextUp.rejected` and `nextUp.rewatch`, and the response carries both flags. `PUT`/`DELETE /me/next-up/rejections/:id` and `/rewatch/:id` are gone; `GET`/`PUT /me/next-up/rules` stay.
- **A viewing is removed by its own id** — `DELETE /me/watched-history/:historyId` replaces `DELETE /metadata/:id/history/:historyId`, and `GET /me/watched-history/:metadataId/watched` is gone. Use `GET /me/watched-history?metadataId=` to check a title.
- **Series and media-file preferences are resources** — `GET`/`PATCH /me/series/:metadataId/preferences` (specials policy, episode order, subtitle delay) and `GET`/`PATCH /me/media-files/:mediaFileId/preferences` (subtitle delay; `null` removes the file override) replace `/me/series-preferences/*` and `/me/media-files/:id/subtitle-delay`. Both return the stored state.
- **Account security lives under `/me`** — sessions (`GET /me/sessions`, `POST /me/sessions/revoke-others`, `DELETE /me/sessions/:sessionId`), the password (`PUT /me/password`) and two-factor (`GET /me/two-factor`, `POST /me/two-factor`, `/confirm`, `/disable`, `/backup-codes`) replace the `/auth/sessions`, `/auth/change-password` and `/auth/two-factor/*` management routes. Sign-in two-factor is one route, `POST /auth/two-factor/verify` with `method` `totp` or `backupCode`.
- **Sign-in providers are `/auth/providers`** — `GET /auth/providers` and `POST /auth/providers/:providerId/{login,begin,complete}` replace the `plugin-providers` and `plugin/:providerId` routes. An external identity provider that registered the old `/v1/auth/plugin/:providerId/callback` redirect address must register `/v1/auth/providers/:providerId/callback`.
- **Server state, setup and announcement are separate resources** — `GET /server` (version, contract version, minimum web version, health; `include=capabilities`), `GET /server/capabilities`, `GET /setup` (first-run state plus the screen to open next), `GET /announcement` (`404` while none is published), `GET /me/permissions` and `GET /me/navigation` replace `GET /bootstrap`, `GET /capabilities` and `GET /setup/status`. Nothing aliases the old routes: clients call the new ones.
- **Profiles live under `/me/profiles`** — `/me/profiles` and `/me/profiles/:id` (with `/avatar`, now `PUT`, and `/preferences`) replace `/profiles`, the active profile is switched with `PATCH /me/sessions/current`, and `GET /profile-policies` and `GET /preferences/defaults` replace `/profiles/policies` and `/profiles/preferences/defaults`. A profile now carries `hasPin`, so `GET /profiles/:id/pin` is gone.
- **Title state routes are regular** — a pin is `PUT/DELETE /me/continue-watching/:metadataId/pin`, viewing insights and the yearly wrap-up are `GET /me/insights` and `GET /me/wrapped`, and the history download is `GET /me/watched-history/export`. The old `/pins/`, `/watched-history/insights`, `/watched-history/wrapped` and `/history/export` routes are gone. Continue Watching state is one patch: `PATCH /me/continue-watching/:metadataId` takes `{ dismissed?, pinned? }` with at least one field, so hiding, restoring and pinning a title are one write.
- **Rating a title is one route** — `PUT /me/ratings/:metadataId` creates or replaces the rating and answers `200` with it; `POST /me/ratings` is gone.
- **A rating is the 0–2 bucket only** — a profile's rating of a title is `0` (disliked), `1` (liked) or `2` (loved); the exact 0–10 value is no longer stored or returned. A 1.6 client that sends only `ratingValue` still works through the compat route, which converts it to the bucket.
- **The watchlist is addressed by title** — `PUT /me/watchlist/:metadataId` puts a title on the list (idempotent), `POST /me/watchlist/bulk-create` and `bulk-delete` take `metadataIds` (up to 500), and the toggle route is gone: clients send the state they want.
- **Playlists live under `/me/playlists`** — the routes of `/playlists` and its items move to `/me/playlists`, and `GET /me/playlists/:playlistId` reads one playlist.
- **Notifications and push devices live under `/me`** — `GET /me/notifications` is the one paginated list (`read=false` for unread, `total` is the unread count), `POST /me/notifications/bulk-update` and `bulk-delete` act on several, and push devices are `/me/push-devices`. The array list, `/page` and `/unread-count` routes are gone.
- **Downloads live under `/me/downloads`** — a download is prepared with `POST /me/downloads`, one is read with `GET /me/downloads/:jobId` (`404` when missing or not yours, instead of `200` with `null`), and the smart-download preview is `GET /me/downloads/plan?metadataId=`. The `downloadUrl` of a finished job points at the new file route.
- **The calendar and the popular list are their own resources** — `GET /calendar` replaces `GET /discover/upcoming`, and `GET /discover/popular` replaces `GET /discover/top10`.
- **Library routes are regular** — `POST /libraries/bulk-scan` scans every library, `DELETE /libraries/:libraryId/scan` cancels a library's scans, `PUT /libraries/:libraryId/image` replaces its image, and the ignored sidecar assets are `GET /libraries/:libraryId/sidecar-assets`. Uploading an avatar is `PUT /me/profiles/:id/avatar`, and both uploads keep their upload size limit.
- **Files, playback and subtitles use their own names** — a file is checked with `POST /media-files/:mediaFileId/verify` (not `/scan`, which a library scan owns), a cast link is `POST /playback-sessions/:sessionId/cast-links`, and subtitle providers are `GET /subtitle-providers` and `PATCH /subtitle-providers/:providerId`.
- **Three admin routes are regular** — an administrator sets a password with `PUT /admin/users/:userId/password`, the audit filter values are `GET /admin/audit/facets`, and a trickplay operation report is `GET /admin/operations/:operationId/report`.
- **Jobs and operations are their own admin resources** — the job queue is `GET /admin/jobs` and `/admin/jobs/:jobId`, operations are `/admin/operations`, and the bulk cancels are `POST /admin/workers/bulk-cancel` and `POST /admin/operations/bulk-cancel`.
- **Running a worker category is a bulk route** — `POST /admin/workers/bulk-run` with `{ category }` replaces `POST /admin/workers/categories/:category/run`.
- **A worker schedule is updated with one `PATCH /admin/workers/:workerId`** — `{ enabled?, triggers? }` replaces `PUT .../triggers` and `PUT .../enabled`, and the reply carries the resulting schedule state.
- **The worker history purge is `POST /admin/jobs/bulk-delete`** — it replaces `POST /admin/workers/purge-history` and keeps its `dryRun`.
- **Sessions are an admin resource** — `GET /admin/sessions?userId=` lists a user's sessions, `DELETE /admin/sessions/:sessionId` ends one, and `POST /admin/sessions/bulk-revoke` replaces `POST /admin/users/sessions/revoke`.
- **Registration invites can be listed and withdrawn, and a progress transfer takes `dryRun`** — `GET /admin/registration-invites` lists the unused invites without their tokens, `DELETE /admin/registration-invites/:id` withdraws one, and issuing an invite now also returns its `id` and `expiresAt`. `POST /admin/users/:userId/profiles/progress-transfer` with `dryRun: true` replaces the `/preview` route.
- **The caller's playback sessions live under `/me/playback-sessions`** — `GET /me/playback-sessions` lists them and `POST /me/playback-sessions/bulk-delete` with `{ all: true }` ends them all, replacing `GET` and `DELETE /playback-sessions/mine`.
- **Bulk download actions are three routes** — `POST /me/downloads/bulk-cancel`, `bulk-retry` and `bulk-delete` take `{ jobIds }` (at most 50) and replace `POST /me/downloads/bulk` with its `action` field.
- **Plugin-defined routes are served under `/ext/:pluginId/*`** — `GET /v1/plugins/<id>/...` and its siblings move to `/v1/ext/<id>/...`; `GET /plugins` still lists the installed plugins. Plugin READMEs and UI code that call a plugin route by its absolute path must use the new prefix.
- **Admin system reads live under `/admin/system`** — `GET /admin/system` (was `/admin/stats`), `/admin/system/caches`, `/admin/system/resources` and `/export`, `/admin/system/ffmpeg` and `/refresh`, `/admin/system/processes`, `/admin/system/remote-access`, `/admin/system/upgrade-readiness` and `/admin/system/diagnostics`. Folder browsing is `GET /admin/directories`, the image-cache purge is `DELETE /admin/system/caches/images?dryRun=`, backup targets are `/admin/backup-targets`, and the trickplay and derivative summaries are `GET /admin/trickplay`, `/admin/trickplay/artifacts` and `/admin/derivatives`.
- **Maintenance previews are a `dryRun`, not separate routes** — settings import and reset, database restore, update install, update rollback and the combined install (`target: "all"` on `POST /admin/update/install`) validate and return their plan with a single-use `confirmToken` by default; `dryRun: false` with the token runs them. `GET /admin/update` replaces `GET /admin/update/status`, and the `/preview` and `install-all` routes are gone.
- **Log files are a resource** — `GET /admin/log-files`, `GET /admin/log-files/:fileId` (`current` is the active log), `DELETE /admin/log-files/:fileId`, `GET /admin/log-files/bundle` and `POST /admin/log-files/bulk-delete` with `{olderThanDays, dryRun}` replace the `/admin/logs/*` file routes; `GET /admin/logs` still reads entries.
- **Sidecar admin routes use bulk verbs and `dryRun`** — `POST /admin/sidecars/orphans/bulk-delete` and `/bulk-move` replace the `DELETE` and `/move` routes, and `POST /admin/sidecars/rebuild` takes `dryRun` (and `metadataIds` for a single title) in place of `/rebuild/dry-run` and `/save`.
- **Trickplay, curation and admin download routes are resources and bulk verbs** — `/admin/media-files/:mediaFileId/trickplay` (`POST`, `DELETE`), `/admin/trickplay/bulk-generate|bulk-regenerate|bulk-delete`, `/admin/derivatives/trickplay/bulk-migrate` and `/orphans/bulk-delete`, `/admin/curation/findings/bulk-match|bulk-ignore|bulk-block`, and `/admin/downloads` with `DELETE /admin/downloads/:jobId`.
- **Plugin admin routes follow the resource rules** — `PATCH /admin/plugins/:pluginId` takes `{enabled, pinned, cspEnabled}` in place of the enable, disable, pin and csp routes; `PUT`/`DELETE /admin/plugins/:pluginId/grant` approve and revoke consent; `DELETE /admin/plugins/:pluginId` uninstalls (with `dryRun`); `DELETE /admin/plugins/:pluginId/config` resets values and `DELETE /admin/plugins/:pluginId/call-stats` clears circuits; `POST /admin/plugins/bulk-reload` and `/bulk-update`, `GET /admin/plugins/call-stats`, `POST /admin/plugins` (catalog install), `POST /admin/plugins/uploads` and `/uploads/validate`, `/admin/plugin-repositories` and `/admin/plugin-catalog`.
- **The admin dashboard composites are gone** — `GET /admin/dashboard` and `GET /admin/dashboard-view` are removed; the dashboard reads the stats, libraries, operations, audit, log and update resources it shows. Backup files download from `GET /admin/database/backups/:fileName`, and a maintenance operation reads from `GET /admin/maintenance-operations/:operationId`.
- **Season and smart downloads are one bulk route** — `POST /me/downloads/bulk-create` takes `scope: "season"` or `scope: "next-episodes"` (with `dryRun` for the plan) in place of `/me/downloads/seasons`, `/smart` and `/plan`.
- **Title merge and split previews are a `dryRun`** — `POST /admin/metadata/:id/merge` and `/split` take `dryRun: true` to report what would change; the `/merge/preview` and `/split/preview` routes are gone.
- **Playback progress and watch state follow the resource rules** — `PUT`/`DELETE /me/playback-progress/:mediaFileId` replace the `/me/media-files/:id/playback-progress` routes, `GET /me/playback-progress?metadataId=` reads a title, and `POST /me/watched-history/bulk-create` and `/bulk-delete` replace `/me/watch-state/bulk`.
- **Every operation in the OpenAPI document has an `operationId`** — routes that are not named explicitly get the lower-case method followed by the path (`postV1MeDownloadsByJobIdCancel`), and a test fails when an operation has no unique id, description, tag or success response.
- **Watch state on the title list** — `GET /metadata` accepts `include=state` and adds `state` (`inWatchlist`, `status`, `progressPercent`) to each row, and an explicit `metadataIds` list is no longer limited to titles with files. `GET /me/watchlist/statuses` and `GET /me/watch-statuses` are removed.
- **One search route** — `GET /metadata/search/global` is removed; `GET /search` with `types=movie,tv_show` returns the same titles, still hiding titles above a restricted profile's rating ceiling.
- **Deletes answer 204** — removing a title, library, image, subtitle, media file, markers, playlist or playlist item, push device, profile, session, rating, watchlist entry, watched-history entry, playback progress, continue-watching entry or pin, or a plugin repository answers `204 No Content` instead of `{ success: true }`.
- **Idempotent writes answer 204** — pinning a continue-watching title, adding to the watchlist, saving playback progress, logging a watched-history entry, reordering libraries or playlist items, marking a notification read, signing out other sessions and setting a user password answer `204 No Content` instead of `{ success: true }`.
- **Admin and library deletes answer 204** — revoking an API key, a registration invite or a user session, deleting a download job or the announcement, and removing a library image or icon answer `204 No Content`.
- **Title history under `/me`** — a profile's viewings of one title moved from `/metadata/:id/history` to `/me/title-history/:metadataId`, and recording a viewing answers `204`.
- **Discover lists** — `GET /discover` is replaced by `GET /discover/recommendations`, `/discover/trending` and `/discover/recently-added`, each returning `{ data }` and taking `limit`, `type` and `fields`; recommendations also take `include=reasons`.
- **The server stays out of search engines** - Every response carries an `X-Robots-Tag` header that forbids indexing, following, archiving, snippets and image indexing, and `/robots.txt` disallows every crawler, so a self-hosted instance is reached only by its exact address.
- **A restore preview reports whether stored secrets survive** - the preview adds `secretFingerprintMismatch` for a backup sealed under another server secret and `missingSecretFingerprint` when its manifest carries no fingerprint (legacy or uploaded), so an administrator sees it before confirming the restore instead of only in the server log.
- **New auth secrets must be at least 32 characters** - a `BETTER_AUTH_SECRET` supplied in the environment or generated on first boot that is shorter is refused at startup; a shorter secret already persisted by an older install keeps working with a warning so existing sessions and sealed data stay readable.

### Additional measurements

- **Watch state of a card grid** — one `GET /metadata?metadataIds=…&include=state` request now replaces the two status requests. In-process on the test database, a response for 50 titles is 6,846 bytes and takes a median 1.7 ms, against 3,163 bytes and 1.1 ms without `include`; for 500 titles it is 68,797 bytes and 6.8 ms, against 31,964 bytes and 5.2 ms. Measured with 15 runs after one warm-up, no network.

### Fixes

- **Hardware decode is verified at boot** - a GPU whose decoder fails is demoted to software with one warning instead of failing every stream that trusts the encode-only verdict; the cold capability probe grows by about 100 ms.
- **A restore result written before the upgrade stays readable** - a missing field is normalized instead of rejecting the file.
- **The restore marker is fsynced before the revert is recorded** so a crash cannot leave a marker whose reverted bytes are missing.
- **Realtime resync replays whole sequence groups** - a split group can no longer end with resync.complete while an event is missing, and a reset that cannot be delivered closes the connection instead of leaving a silent gap.
- **Trickplay jobs skipped for a full disk or memory pressure are retried later** - they stay pending with a 5 minute delay (capped) instead of being marked completed, so previews are not silently lost.
- **In-flight request deduplication keys on `if-modified-since`** - a follower without validators no longer receives the leader's 304.
- **Identity responses of compressible bodies advertise `Vary: Accept-Encoding`** so shared caches keep the variants apart.
- **HEAD on a public GET path takes the anonymous early-out** - no session lookup when a cookie is present.
- **A realtime reset that cannot be delivered closes the connection** - the client is no longer left on a stale cursor with its queued events cleared, and the inbound frame cap counts bytes like the transport does.
- **A dropped realtime frame no longer skips an event forever** - Bun's send status 0 (dropped) is now counted and the socket closed after five instead of being reported as delivered, so the replay cursor never advances past a lost event; frames sent while the socket was still opening wait instead of being silently discarded.
- **A failed restore keeps its rollback markers and an empty staged release can no longer report success** - markers are removed only when the restore fully succeeded, and moving a release that yields nothing fails the install instead of silently clearing the swap.
- **Migration retries no longer pile up full database snapshots** - a matching pre-migration snapshot is reused (same version, tags and bytes) and old ones pruned to the retention setting, a legacy v0 journal is upgraded instead of bricking boot, the free-space guard reserves the migration WAL on the database volume, and a corrupt pre-restore copy is refused instead of installed.
- **Update recovery no longer throws away the only backup** - an interrupted swap with an unreadable or mismatched version marker restores the live tree instead of discarding it, Windows starts complete a half-moved pending release, and a configured ffmpeg path in settings.env is exported to the server process.
- **One XML worker error no longer rejects the whole parse queue** - queued documents are drained by the respawned worker with a bounded retry: the max event-loop gap drops 85.2 -> 1.1 ms and 9/9 requests are preserved instead of 0/9.
- **Silent realtime peers are reaped again** - liveness counts only inbound frames now, so a half-open connection that stopped reading or ponging is closed after 60 s of inbound silence (neither Bun's idle timeout nor the old sweep could reap it while the server kept sending heartbeats); a socket whose send throws is closed instead of staying open outside the connection cap.
- **A failed plugin can be updated, configured or retried again** - the admin actions no longer refuse every lifecycle action for a plugin whose load failed; its record is status-only and the next load replaces it, so the update that fixes a broken plugin is no longer blocked (only a plugin that is no longer loaded stays incompatible).
- **Changing the ffmpeg hardware device applies immediately** - the detected DRM device was memoized for the process lifetime, so a refreshed capability probe and the admin view kept the boot-time device until restart; it is now read live on each call (the memo was removed, not re-keyed).
- **A rolled-back metadata write no longer logs a provider link it never stored** - the link record is emitted after the write transaction commits, so a failed write leaves no misleading log line.
- **Queued sidecar rewrites finish before shutdown** - the metadata sidecar sync drains its in-flight and queued keyed writes before the database closes, so a rewrite requested just before shutdown is no longer lost until the next mutation.
- **A failed cleanup no longer hides the original plugin error** - when installing or extracting a plugin fails and removing its staging files also fails, the caller gets the original error (the cleanup failure is logged); a cleanup failure after an otherwise successful operation still propagates exactly as before.
- **Rate-limit and input-validation error responses are declared in the API contract** - every rate-limited operation declares `429` (except the public plugin UI and HLS segment routes outside the limiter), and every operation whose request schema can reject input declares `400`, alongside the missing authentication, origin and plugin-route errors, with the published snapshot and completeness gate updated.
- **Offsite retention leaves copies from another server instance alone** - backup manifests record the data directory's instance identity, and target retention only counts and deletes this instance's automated copies; manifestless, legacy and foreign-instance copies in a shared target directory or prefix are never deleted.
- **Backup uploads stream to disk with a two-gigabyte default ceiling** - a multipart backup upload is written straight to an owner-only staging file under the configurable `system.database.backupUploadMaxBytes` cap, cleaned up on failure, and no longer limited to the 50 MiB ordinary upload ceiling; uploads remain off by default with the setting exposed.
- **Backup retention keeps separate pools and a daily default** - automated rotation no longer deletes manual, uploaded, pre-update, pre-restore or pre-migration copies and always keeps the newest verified automated backup, while the default backup schedule runs daily.
- **Backup targets and stored paths are checked against the installation** - a local backup target cannot overlap the server data directory or an active library root, existing operator directories are never chmodded (a non-owner-only mode is warned about), and doctor and admin status report stale absolute `paths.*` overrides left by a move without rewriting them.
- **A clean installation can restore a backup before setup** - `POST /setup/restore` validates a backup, queues the restore behind the setup token/loopback guard and skips the first-run wizard after the restart; the terminal restore result is persisted and shown once to the database page, and admin status reports the last verified backup age and last restore duration.
- **Rollback settings that an older server cannot parse trigger one notice** - settings that fall back to defaults after a version rollback are listed in a one-time admin notice instead of disappearing silently.
- **First-run setup advertises all LAN interfaces** - while setup is incomplete and no public URL is set, the setup state lists every non-loopback IPv4 and IPv6 address with its interface and family label.
- **Release tooling uses stable pins and supports RC pre-releases** - TypeScript is pinned to a stable release, Windows CI runs a typecheck, and a versioned release-candidate tag publishes as a GitHub pre-release.
- **Sign-in checks two-factor only after the password and announces one completed login** - a failed password attempt answers the same invalid-credentials error whether or not the account exists or has TOTP configured, and the login hook runs once when the login completes instead of also on the temporary two-factor challenge session.
- **Login budgets stay per account behind a shared address** - the login route's five-per-minute budget is keyed by account and client address, so different accounts behind one NAT or proxy address no longer spend each other's attempts.
- **An account limits its active sign-in sessions** - completing a login past the configurable per-account cap (default 20) ends the oldest sessions together with their devices, streams and sockets, and leaves the newly completed session signed in.
- **Plugin sign-in redirects land on the app and plugin HTTP has a default quota** - the host callback URL answers with a redirect to the app carrying the provider's query parameters for client-side completion, and a plugin that omits its HTTP request quota is limited to 60 requests per minute while legacy hosts stay as documented.
- **Security events and old logs are kept under explicit limits** - failed two-factor verifications are audited with the account and client address, security event rows are retained for 30 days, and rotated log archives older than seven days are gzip-compressed.
- **An unhandled promise rejection stops the server gracefully** - an unhandled rejection now logs at fatal level and triggers the normal shutdown with exit code 1, like an uncaught exception.
- **A configured webhook receives critical alerts even with no types selected** - critical server notices deliver to a configured webhook URL while optional notifications still need their type selected.
- **Backups with unexpected schema objects are refused and deleted accounts leave no stale references** - restore refuses a backup containing views or triggers other than the known FTS maintenance triggers, and deleting an account clears its user references in non-audit tables while keeping audit rows.
- **Account and profile deletion can preview its impact** - passing `dryRun=true` to the admin user or profile delete routes returns the profile, active-session, avatar-file and plugin-refusal counts without deleting anything.
- **Filter options honor the profile rating ceiling for the ratings range** - the ratings range in `GET /v1/metadata/filter-options` is computed from titles the active profile may see, while every other filter block stays global.
- **Test mode requires the test harness flag** - `NODE_ENV=test` alone no longer keeps generated secrets in memory or suppresses log files; only the explicit preload flag used by the test suite does.
- **Restricted catalog reads require an active profile** - catalog list and detail routes now refuse a restricted account that omits its profile, so the rating ceiling cannot be bypassed by leaving the profile header out.
- **Profile unlock proof is session-bound and short-lived** - a profile-unlock token now expires after one hour and only works for the sign-in session that issued it, while API keys can never unlock a PIN-protected profile with a browser cookie.
- **Local artwork sources stay inside the configured libraries** - sidecar artwork paths are confined to active library roots, including symlink targets, before the image is read or resized.
- **The database filename cannot escape the data directory** - `DB_FILE_NAME` accepts only a plain filename, so it cannot point outside `ROOT_DIR`.
- **Database files and data sidecars are created owner-only** - the server sets a restrictive process umask and pre-creates the database with owner-only permissions, the launcher sets the same umask and the sample systemd unit adds process hardening and `UMask=0077`.
- **Health reports a read-only database and a full data volume** - the database probe checks write access and reports read-only as degraded, and disk health samples both the transcode and data volumes and reports the worse one.
- **Plugin requests are authorized before their body is read** - an unknown plugin route or refused caller answers without buffering or waiting on the request body.
- **Audit rows keep their actor after account deletion** - audit entries snapshot the actor id, email and name at write time and no longer lose attribution when the account is removed.
- **Profile PIN work has a concurrency cap** - argon2 hashing and verification are limited to two concurrent operations, so a burst of requests cannot allocate unbounded memory.
- **The API reference uses a pinned, integrity-checked script** - the interactive documentation loads a fixed API reference version with a Subresource Integrity digest instead of an unpinned CDN bundle.
- **Update and backup retention protect live recovery points** - update rotation keeps the backup linked to the current rollback point, SFTP retention ignores manifest-less copies instead of failing midway, the backup child opens the live database read-only, backup listings prefer the manifest timestamp, the backup heartbeat is seeded at startup, offsite replication has a size-scaled timeout and a second concurrent restore is refused.
- **Deduplicated responses keep scheme-dependent headers apart** - an HTTPS leader and a plain-HTTP follower no longer share a response, so HSTS is never replayed over an insecure connection.
- **Release and CI gates fail closed** - the release gate accepts only a successful CI conclusion (apart from explicitly allowed skipped runs), refuses to overwrite an existing release's assets, and a PR test selection that matches no tests fails unless the diff is documentation-only.
- **Cross-origin downloads can read their filename** - CORS responses expose `Content-Disposition`.
- **Error details and webhook URLs are projected safely** - error `details` are restricted to JSON-safe records, arrays and primitives, and webhook URLs are redacted to their origin in settings views, exports and audit snapshots, and writing a redacted form back keeps the stored URL.
- **Password recovery reads the password from stdin or a prompt** - `admin:reset-password` takes a piped or prompted password and warns when `--password` is passed on the command line.
- **Critical notifications bypass the per-channel hourly limit** - security and reserved server alerts still reach plugin channels after a channel's hourly budget is spent.
- **HLS playlists use the canonical media type** - playlist responses are served as `application/vnd.apple.mpegurl`.

- **The Teens profile template locks switching** - creating or seeding the Teens policy now turns on profile switching lock, so a teen cannot leave for an unlocked profile; existing policies are not changed.
- **Account passwords use current scrypt parameters with a rehash path** - new and changed passwords use a versioned scrypt hash at the 128 MiB OWASP parameters, while existing hashes keep signing in and are upgraded after the next successful sign-in without a password reset.
- **Common passwords are refused** - registration, first-run setup, password change, admin password set and offline recovery reject a curated set of commonly breached passwords, alongside the existing 8-128 character limit.
- **Password changes check the current password first** - a wrong current password is refused before the new password is hashed, and a self-service password change also revokes the account's API keys like the admin and recovery paths.
- **A malformed PIN hash is an internal error** - profile PIN verification reports a stored hash it cannot process as an internal failure instead of a wrong PIN.
- **One session's sign-out keeps other sessions' push devices** - push devices are bound to the sign-in session that registered them, so revoking one session or signing out removes only that device while revoking all sessions removes all of them.
- **A natural session expiry ends its playback streams** - streams, including cast receivers, now end when the sign-in session expires or leaves the account's session policy instead of continuing until the cast link expires.
- **Cookie domains and WebSocket origins are stricter** - a malformed `APP_COOKIE_DOMAIN` is refused at boot and never written to `Set-Cookie`, and a WebSocket origin must match the request's scheme, host and port (with the browser-visible scheme restored behind a trusted TLS proxy) so another port on the same host cannot open an authenticated socket.
- **A request body without a valid Content-Length is refused with the JSON envelope everywhere** - chunked uploads and any body-bearing request without a declared numeric length no longer reach the runtime's plain-text 413 or the taller backup-upload transport ceiling; every route answers the same `validation.payload_length_required` problem, and clients that upload files send a length.
- **The health probe cannot freeze the server on a locked database** - it reads over its own query-only connection with a short lock wait, so `/health` reports the database unavailable instead of stalling the event loop for the main connection's five-second busy timeout.
- **The release launcher reads one `.env` for everything** - the server and administration commands (`start.sh doctor`, …) both load the `.env` of the installation folder, instead of each reading the one in its own working directory.
- **The sessions list only shows sessions that still work** - a session already ended by the account's lifetime or idle limit is no longer listed, and each listed session's `expiresAt` is the earliest of those limits and Better Auth's own sliding expiry; the admin user list counts active sessions under the same limits.
- **Deleting an account cleans its files at once** - the avatar images, download artifacts and discover snapshots the account leaves behind are swept during the deletion instead of waiting for the daily maintenance pass.
- **Plugin and worker error fields carry stable codes** - the `error` field of a bulk plugin action, a worker job, a worker operation and a scheduled task's last run is a catalogued code (the plugin's own code when it has one), never a raw exception message; the 1.6 compat reply forwards the same.
- **The legacy metadata refresh keeps its 1.6 request budget** - the compat route is limited to five requests per minute like the 1.6 route it replaces, instead of being bounded only by the global limiter.
- **A two-factor challenge is not announced as a login** - the `user.logged-in` event and its audit entry fire only once a sign-in actually completes, instead of also when a password sign-in merely starts a two-factor challenge and again after it is verified.
- **`db:backup` follows the server's backup settings** - the CLI backup now loads the stored settings, so it lands in the configured backups folder, replicates to the configured offsite targets and applies the same rotation as an automatic backup; an explicit target file is written directly as before.
- **An abandoned TV pairing leaves no live sign-in** - a pairing code that expires, is evicted, or loses its profile or account now ends the session it created at authorization, while a code the TV actually redeems keeps it.
- **A cross-site link cannot trigger fresh health probes** - `?fresh=true` runs the synchronous probes only for a non-navigation request or one carrying an explicit `X-Health-Fresh: true` header, so an administrator's browser cannot be made to run them from another site.
- **A disconnected request is still in the access log** - an aborted request keeps its 499 answer and now logs the route and caller at info level instead of leaving no entry.
- **A malformed plugin archive is a domain error** - corrupt zip, gzip or tar input is refused with `plugin.archive_invalid` instead of a raw decoder error escaping the response envelope.
- **A ban ends API keys too** - blocking an account revokes its API keys together with its sessions and push devices, so none of them come back after an unban.
- **The API reference has its own request budget** - `/openapi` and `/openapi/json` are limited per client address like the rest of the server instead of being unthrottled.
- **An administrator with an API key can delete accounts** - deleting a user no longer fails when the caller authenticated with an API key instead of a browser session.
- **A health check says whether its fresh probe ran** - when `?fresh=true` is requested without administrator rights the answer now carries `X-Health-Fresh: false` (the cached result is returned as before), so a client can tell a live check from a cached one instead of assuming the flag was honored.
- **Log lines keep their real timestamp** - plain-text log entries are dated from the log file instead of the moment the viewer reads them.
- **The metrics endpoint reports the heap limit** - `/metrics` exposes the process heap limit beside the used heap, so heap usage can be alerted on.
- **A forwarded client address needs a local proxy** - `X-Forwarded-For` is honored only when the connection itself comes from a loopback or private-network address, and first-run setup without a token requires a loopback connection with no forwarded non-loopback hop, so a direct client can no longer choose its own address or reach setup through a same-host proxy.
- **`APP_SECURE=true` no longer breaks LAN HTTP sign-in** - it is now a ceiling: plain HTTP requests never get Secure cookies, while HTTPS and requests whose scheme is unknown keep them. Startup warns when the setting cannot match the deployment instead of failing silently.
- **HTTPS origins behind a TLS proxy are accepted** - the origin check restores the scheme a trusted proxy reports in `X-Forwarded-Proto`, so state-changing requests from an `https://` page are no longer refused just because the inner hop is plain HTTP.
- **Every 127.x address is loopback** - origin trust, cookie-domain and local-network checks now treat all of `127/8` and `::1` as loopback, not only `127.0.0.1`, and the auth layer's trusted-origin list covers the whole loopback range.
- **One LAN definition everywhere** - proxy trust, discovery, origin trust and quality profiles now share the same local-address rule, which also covers IPv6 unique-local and link-local, IPv4 link-local and shared/CGNAT addresses such as Tailscale's `100.64/10`; `network.trustLocalNetworks` accepts IPv6 origins like `[fd00::1]`.
- **Shared cookie domains follow the request URL** - the subdomain cookie decision is evaluated against the URL the request was sent to, so a same-origin LAN name gets its cookie whenever CORS would accept it.
- **Plugins see one trusted client address** - a client-supplied `X-Forwarded-For` is replaced by the server-resolved address (or dropped when none was resolved) before a plugin route handler runs.
- **Integer environment variables must be plain digits** - values like `1e2`, `0x10` or `3030.9` now fail startup with a clear message instead of being silently reinterpreted.
- **The remote-access environment snippet is safe to paste** - it no longer forces `APP_HOST=127.0.0.1` (which breaks Docker containers that must listen on `0.0.0.0`), and it carries no comment inside a value.

- **State-changing requests without an Origin must prove they are not cross-site forms** — an origin-less mutation carrying a cookie or hitting an auth route now needs a non-simple header (such as a JSON content type or `x-client-shell`) or a same-origin/none `Sec-Fetch-Site` marker, while a cross-site marker is refused, so a cross-site form cannot log a browser into an attacker's account. Plugin redirect and device sign-in flows are bound to the browser that started them with a signed, HttpOnly flow cookie.
- **Origin trust uses exact native shells and one allowed-origin list** — only the exact Tauri, Capacitor and Android shell origins are trusted, a bare `*` origin entry is rejected and never matches numeric hosts, unusable origins are refused when saved instead of silently ignored, `APP_ALLOWED_ORIGINS` seeds the setting without staying trusted after an administrator removes it, and the static Better Auth list covers HTTPS private ranges and IPv6 loopback.
- **CORS answers and refusals stay origin-correct** — plugin UI asset preflights from an untrusted origin get the same wildcard answer as their GET, host allow-list 421 refusals carry CORS headers for a trusted origin, and concurrent deduplicated requests from different origins no longer share the leader's CORS headers.
- **Configuration and proxy fixes** — an invalid `APP_PUBLIC_URL` fails startup with a clear variable message instead of a raw stack trace, the example environment no longer hard-codes a localhost public URL, and the bundled nginx proxy forwards the Host header with its port.
- **Error responses keep their envelope** — oversized bodies, method mismatches and other errors now return the problem JSON details instead of an empty body, and an error thrown while handling an error still answers the standard envelope.
- **Socket and crash failures are contained** — an async realtime socket handler failure logs and closes that socket instead of becoming an unhandled rejection, a fatal exception exits non-zero so service managers restart the server, and process-fatal logs survive the `fatal` level.
- **Logs protect secrets and stay bounded** — SQL slow-query and trace logs record only parameter type and length (and never bind values in the trace file), failed logins and refused admin access are audited without passwords, request ids are validated and carried into service/query logs and across deduplicated error responses, log files rotate at a size cap with owner-only permissions, trace output reaches the debug log, and a full disk or failed log stream disables that sink instead of crashing the server.
- **Log history and plugin streams keep their failures visible** — a history export read failure is logged while the stream errors, and a failing plugin response stream is logged instead of disappearing silently.
- **Log reads, worker errors and proxy logs stay accurate** — the log viewer reads the replacement file cleanly after a rename rotation, missing-session debug logs no longer include the query string, worker failures log the full error, and the reverse proxy masks cast-link paths in its access log.
- **Security events reach the audit trail and security log** — login failures, account lockouts, rate-limit refusals (including two-factor attempts), refused admin access and session revocations record warning-level security events and audit rows with client metadata, never passwords or tokens.
- **Unknown stored account roles stay ordinary users** — only the exact `admin` role grants administrator rights; legacy or unknown role values normalize to `user` when an account enters the session, API-key, plugin-login or two-factor boundary.
- **Rate-limit refusals stay audited without amplifying writes** — a denied key records one security event per limiter window, and rejected cookie sessions now record their revocation; SQL error stacks redact newline-containing bound parameters, and CLI or settings-triggered revocations carry the actor metadata that is available.
- **Playback session switching bounds the optional Idempotency-Key** — an empty or over-255-character key is refused with the same validation error as session creation.

- **Backups stay complete and verified** — a failed snapshot no longer leaves a partial file that retention counts, backups check free space first, backups and uploads run one at a time, retention keeps the newest verified copy and never deletes the backup a restore is using, and uploaded backups are owner-only with a manifest. Backup verification gets more time for large files instead of deleting a healthy copy on a fixed one-minute timeout, and pre-migration snapshots are checked with SQLite before they are used.
- **Database restores verify their staging and recover cleanly** — the staged copy is owner-only, fsynced and checked against the manifest before the swap, the copy fallback swaps through a temp file instead of overwriting the live database, a pending swap marker is resolved against the restored file's hash at boot, and leftover staging files are swept. Confirmation is consumed atomically after the restore guards pass and before staging, so a stream-blocked attempt can retry while a replay or expiry cannot race the restart; restore results are logged outside the restored database.
- **An interrupted restore finishes at the next start** — a swap whose helper died with the old process (a container restart) is completed before the database opens, and the staged copy is swapped only when it still matches the hash the marker recorded; a marker without that hash is never applied blindly.
- **A database can be restored from the command line** — `bun run db:restore <backup.sqlite>` restores a backup without opening the live database, for a corrupt file or a server that does not start; it checks the backup first, refuses while the server holds the data directory and keeps the previous file beside the restored one. An unfinished restore left by an interrupted swap is set aside on disk first, so the next start cannot re-apply it over the restored database. An unreadable database now fails with that recovery instruction instead of a raw SQLite stack.
- **A missing database is not a fresh install** — when the data directory already holds ReelVault data but the database file is gone (a detached disk or a bad mount), startup refuses with a recovery instruction instead of silently creating an empty database and splitting writes from the old data.
- **A lost or replaced secrets file becomes visible** — backups record a tag of the secret that sealed their stored secrets, and a restore prepared with a different secret is reported loudly at boot instead of silently leaving every encrypted value unreadable.
- **An empty environment value means unset** — a `VAR=` line in `.env` (such as the `SETUP_TOKEN=` left by copying `.env.example`) no longer refuses startup with a schema error.
- **Server rollback refuses an incompatible database** — a rollback to a server version that does not know the live database's migration tags is refused with `database.schema_newer` instead of leaving the server in a restart loop; doctor explains how to recover.
- **Importing settings keeps stored backup secrets** — importing an exported settings document no longer replaces an S3 backup target's secret with the redaction marker.
- **Malformed secrets files are preserved** — when a secret cannot be read and must be regenerated, the original file is kept as `secrets.env.bak`.
- **CLI database backup and vacuum are safer** — `db:backup` writes owner-only backups under the standard backup name pattern, and `db:vacuum` snapshots the database before rewriting it.
- **Every database snapshot is owner-only** — pre-migration and pre-data-migration snapshots, their manifests and the backups folder now get the same owner-only permissions as admin backups and uploads, and a missing data folder is created owner-only.
- **Secrets stay out of logs, child processes and re-imports** — log redaction covers PIN, passphrase, credential and private-key fields, ffmpeg, sftp and the SQLite helper no longer inherit the server's secret environment, and importing an exported settings document keeps the stored webhook signing secret instead of writing the redaction marker.
- **Restore markers, restart helpers and offsite copies are owner-only** — the restore marker, the restart helper script and its markers, a local backup target's copies and SFTP verification downloads are no longer readable by other users of the host.
- **The web UI serves only known, visible files** — hidden path segments and files with an unknown extension under the web folder answer 404 instead of being served.
- **Large deduplicated enqueues complete** — batches above a thousand pairs no longer stop with an expression-depth error.
- **Library filesystem paths are administrator-only** — `GET /libraries`, `GET /libraries/:id` and the 1.6 compatibility reads omit library paths and path health for non-administrators, including every sibling in a `siblings=true` answer; administrators keep the existing `paths` and `health` includes.
- **Media-file library relations carry only public library fields** — a media file's nested library relation no longer carries administrator configuration such as scan, storage or provider policy, so those fields cannot leak through an include.
- **Plugin rating and watched writes stay on the request's profile** — a plugin request can only write the rating or watch state of its own active profile; a background call without a request keeps naming the profile it acts for.
- **A plugin's media read reports a disabled file as unavailable** — `host.media.get` now reflects the scanner's persisted availability verdict instead of always answering available.
- **Grant changes for legacy v1 plugins are refused** — approving or revoking a v1 plugin's grant answers `plugin.api_version_unsupported` instead of being silently replaced by the automatic grant on the next load.
- **The web UI cannot be served from outside its folder** — a request that would leave the web folder through a `..%20` segment (which Windows normalizes to `..`) or a link planted in the web build that points outside it no longer serves the outside file: direct assets and the app entry answer 404, and a precompressed variant that escapes is dropped so the unencoded asset serves instead.
- **1.6 clients can again confirm update installs, rollbacks and database restores** — a request that carries the preview's `confirmToken` without `dryRun` now runs the action instead of returning a new preview, so the released 1.6 app and web page can complete those maintenance actions on a 1.7 server.
- **The 1.6 playback view applies the profile's playback and download blocks to its actions** — `include=actions` now reports `profile.playback_blocked` and `profile.downloads_blocked` like execution and the title details view do, instead of offering actions the profile cannot perform.
- **A plugin with a partially granted manifest keeps its declared host capabilities** — a declared capability the administrator did not grant now answers `plugin.capability_not_granted` through its host methods instead of leaving the host slot missing, while the granted capabilities keep working.
- **A 1.6 details view for a restricted profile keeps a full similar section** — the content ceiling now filters the ranked similar titles before the page limit instead of dropping blocked rows after reading the first 20, so a profile whose top similar titles are blocked receives the allowed titles behind them instead of a shortened or empty section.
- **A plugin UI entry must stay inside the plugin's UI directory** — `ui.entry` is validated as a confined relative path (no absolute paths, traversal or encoded dot segments, backslashes or controls) because the web UI turns it into a same-origin asset URL; the asset route remains the second layer.
- **Plugin markers enforce the SDK's type, range and ownership rules** — a negative or non-finite marker position and an invalid marker type are refused with `plugin.marker_invalid` before any write, and caller-supplied `source`/`pluginId` are replaced with the host-owned plugin identity instead of being stored; notification reserved-type checks and the 24-hour job timeout cap now read the shared SDK vocabulary.
- **Downloads hide titles outside the profile's content ceiling** — the downloads list and job detail now filter by the active profile's content-rating policy before paging, search and sorting, so a title restricted after a download is not advertised by name/id and cannot be probed with `q`/`sortBy=title`; hidden jobs answer the same 404 as missing ones, while the file route already refused them. The auto-delete preview keeps counting every owned finished download because it describes the real sweep, and cleanup actions remain reachable by id.
- **Plugin UI assets cannot expose extension-less secrets or escaped symlinks** — the public UI asset route only serves allowlisted extensions for direct hits, rejects dotfiles and extension-less files such as `.env` or `config`, and re-confines symlink targets to the plugin UI directory; extension-less deep links still fall back to the nearest `index.html`.
- **A stored plugin config loads leniently and only saving is strict** — an empty or partial `config.json` (including a required field without a default or a value outside tightened bounds) now loads the plugin with field defaults instead of failing it, while saving and the required-field form contract stay strict.
- **Plugins see their own manifest contract and capabilities** — the production host now reports `host.apiVersion` from the loaded manifest (default `1` when omitted) and `host.capabilities` as exactly the capabilities that manifest declares, instead of always advertising the newest API version and every supported capability; capability calls remain gated by the declared and granted sets.
- **A profile's content ceiling applies to title-addressed playback and catalog reads** — playback progress, playback suggestions (single and batch), series up-next/progress, episode neighbors, episode and season lists and episode/season by-id reads now hide titles outside the active profile's content-rating policy exactly like the title and media-file reads (hidden ids answer the same 404 as unknown ones, disappear from filtered lists, and batch suggestions omit them), while profile-less requests keep the previous behavior and policy updates invalidate cached responses.
- **An invalid minimum server version in a web release fails the update check** — a release manifest whose `minServerVersion` is not a valid version now records the check failure instead of being cached with no constraint and silently letting the install precondition pass; fetch or JSON failures still degrade as before.
- **Liveness checks hide process uptime from non-administrators** — `GET /health/live` now applies the same redaction as `/health` and `/health/ready` (zeroed uptime for anonymous and non-admin callers, real uptime for administrators) while keeping its status codes.
- **Stored triggers drop the removed runtime-limit field** — legacy `maxRuntimeMinutes` values left in stored worker triggers are stripped when normalized and returned, so summaries and updates no longer echo a field the contract no longer has.
- **Series preferences answer 404 for an unknown or hidden title** — `GET` and `PATCH /me/series/:metadataId/preferences` now verify the title exists and is visible to the active profile before reading or writing, matching the media-file preference routes, instead of returning defaults or storing a preference for an arbitrary id.
- **Readiness checks hide host details from non-administrators** — `GET /health/ready` applies the same redaction as `GET /health` (zeroed uptime, empty environment, status-only subsystems) for anonymous and non-admin callers while administrators still receive the full readiness details; status codes are unchanged.
- **Invalid query values on SDK-schema routes answer a validation error instead of a server error** — a malformed or out-of-range transformed query value (such as the calendar's `page=0`) from a schema owned by the SDK package is recognised as a decode check error even when the TypeBox class comes from another copy, so it answers `400 validation.invalid_request` instead of 500.
- **Series episode lists follow the profile's episode order and specials policy** — `GET /episodes` for a season or title in the default order and `GET /seasons/:id?include=episodes` now apply the active profile's episode ordering (aired, manual, DVD, absolute) and specials policy, with pagination totals and cursors computed after filtering and ordering; profile-less reads keep the aired order and default specials, and saving, resetting or copying profile preferences invalidates the cached catalog responses.
- **Out-of-range list limits are refused instead of silently clamped** — discover, top-10, upcoming, up-next, continue-watching and marker list limits now answer a validation error when outside their documented range (with the SDK's defaults kept when omitted), matching the 1.7 SDK contract; company metadata, admin audit and resource history limits keep their clamping.
- **Editing a collection with a field projection returns the projected collection instead of failing** — `PATCH /collections/:id?fields=…` now answers through the projected response model like the list and detail reads, so a client asking only for some fields gets those fields instead of a validation failure.
- **Title reads accept all sixteen include fragments** — the by-id include cap now comes from the shared include list instead of a stale hand-tuned limit of 12, and an over-limit or malformed query decode answers `400 validation.invalid_request` instead of a 500.
- **A corrupted lockfile cannot point cleanup or rollback outside the plugins folder** — `previous.backupDirectory` must be a plain basename inside the plugins root just like `directory`, and every install/rollback/cleanup path resolves it through the confined resolver.
- **The install-all preview reports the API contract, not the release version** — `apiContractVersion` in the update plan now carries the contract version (`X.Y.0`) instead of the server's patch release, matching what clients compare against.
- **The 1.6 details view no longer leaks the 1.7 preferred media file** — the compatibility mapping strips `preferredMediaFileId` from season episodes just like `resumePositionSeconds`, so 1.6 responses keep their frozen shape while current reads carry both fields.
- **A tampered plugin package is refused at load instead of having its recorded hash rewritten** — plugin integrity is recorded at install and verified on every load and boot; a mismatch fails the plugin with `plugin.integrity_mismatch` (and reports `integrityOk: false`) without changing `plugins.lock.json`, while packages without a recorded hash still load as before.
- **Blocked profiles get truthful playback and download actions and navigation entries** — action blocks now answer `profile.playback_blocked` / `profile.downloads_blocked` like execution does, and `/me/navigation` lists or hides `player`, `downloads` and `remote` according to the profile policy instead of offering actions the server would refuse.
- **Deleting a library clears cached catalog responses** — titles that only lived in a removed library no longer linger on cached metadata lists, Continue Watching or season reads; the catalog cache is flushed right away.
- **A failed Windows update or rollback keeps its recovery folders** — when a folder move fails, the pending update, the previous-version marker and the displaced folder stay in place so the rollback can be retried instead of requiring manual repair.
- **A locked folder stops a Windows update or rollback without mixing live and replacement trees** — every folder move waits for the previous one to succeed, so the replacement is not nested inside the live folder and a retry still restores the previous version instead of reporting success over a mixed tree.
- **A retried Windows update no longer stops at the launcher files** — the discarded copies are removed whether they are files or folders, so a retry after a locked folder can finish.
- **Merging duplicate titles keeps Continue Watching pins** — a pin on a merged source title moves to the surviving title instead of being dropped, and a profile that already pinned the target keeps its existing pin.
- **The OpenAPI document names every operation** — every route now carries an explicit operation id and summary, public routes are documented as needing no session instead of a cookie, every tag is declared, and the published spec is pinned by a snapshot test so changes to it are deliberate.
- **A library folder that stops answering no longer hangs startup or adoption** — trickplay and subtitle sidecar manifests are now read with a deadline, so an unavailable library directory is skipped instead of blocking boot and subtitle extraction.
- **Revoking an API key also ends its playback** — streams and cast links started under the key stop at once instead of playing to the end of the link, while the owner's signed-in streams keep playing.
- **Rotating an API key also ends its playback under the old secret** — streams and cast links started before the rotation stop at once instead of playing to the end of the link, while the owner's signed-in streams keep playing.
- **Rotating a just-revoked API key no longer answers with a dead secret** — when a key is revoked while its rotation is in flight, the rotation now reports the key as missing instead of returning a new secret that was never stored.
- **Two rotations of the same API key at once no longer both answer with a secret** — when two rotations race, one succeeds and the other is refused instead of returning a secret the winner already replaced. That includes a second rotation landing while the first is still answering: it is refused rather than answered with a secret that is already dead.
- **Rotating an expired API key is refused instead of returning a dead secret** — the rotation answers with a conflict until the key's expiry is extended, instead of handing back a secret that can never authenticate.
- **Deleting a profile also ends its playback** — streams and cast links of the removed profile stop at once, whether the profile was deleted by its owner or by an administrator.
- **Preview and subtitle copies no longer wait on a dead library folder** — trickplay cue tracks, subtitle cache copies and manifest removals now run with a deadline, so startup, subtitle extraction and preview generation skip the unavailable folder instead of hanging.
- **An interrupted subtitle copy is never served as a finished file** — a rendition copy abandoned on an unavailable folder leaves only an unpublished temporary file, so the next adoption copies the rendition again instead of returning the partial text. The daily subtitle cleanup also removes those unpublished temporary files once they are older than its grace period, so failed copies no longer leave files behind in the cache or beside the film. It likewise removes abandoned manifest copies from an interrupted manifest write.
- **Plugin handlers no longer inherit a calling route's request context** — access policies, playback authorizers, operation contributions and auth providers now run without the calling plugin route's context, like event and hook handlers already do, so their background work cannot keep reading that route's request-bound capabilities.
- **A plugin reads watch history only inside its own routes** — the `historyRead` capability now answers only during the plugin's own signed-in route; hooks and event handlers of any plugin, and background work after a route has ended, are refused.
- **Revoking a sign-in also ends its playback** — ending one sign-in, changing a password (for the other sign-ins), signing out, or deleting an account now stops that sign-in's streams and cast links at once instead of letting them play to the end of the film; the sign-in that changed the password keeps its own stream.
- **Settings take effect when they say they will** — changing the new-content window or the watched threshold now refreshes cached catalog and playback views at once instead of after their cache expires, and changing a restart-required setting no longer applies to part of the server until the next start.
- **Previews removed outside the artifact store no longer block new writes** — bytes freed by a media, library or scanner cleanup while a write was in flight are no longer counted afterwards, so writes are not wrongly rejected as over quota while space is free.
- **A trickplay migration that runs out of space can be retried after freeing space** — a move across disks that fails partway leaves no partial preview behind, so the retry moves the generation instead of reporting the destination as taken.
- **A plugin hook that cleans up its own previews no longer stalls artifact writes** — such cleanup is refused immediately with a clear error instead of hanging until the hook times out and then removing the artifact that was just written.
- **A partly failed preview removal no longer blocks new writes** — when removing previews fails partway, the freed space is counted right away, so the next write is not wrongly rejected as over quota.
- **A failed trickplay storage migration no longer blocks the generation** — when a move fails partway, including across disks, the previews and their records return to the previous location, so retrying the migration works instead of reporting the destination as taken.
- **Artifact writes are no longer refused for space a concurrent cleanup just freed** — removing previews while a new one is being written no longer leaves the removed bytes counted, so the next write is not wrongly rejected as over quota.
- **A plugin reacting to a new artifact is no longer turned away** — a handler for a created artifact can now write another artifact for the same owner or clear the stored-size totals after the event, instead of being refused as a nested call.
- **A preview refused for space or a missing file no longer runs plugin hooks** — writes that the size limit or the missing-file check will reject now fail before any plugin hook runs, so rejected writes cause no hook side effects; the binding check still runs under the owner's lock.
- **Plugin routes receive the caller's profile** — a signed-in caller acting under a profile now reaches plugin route handlers as `request.user.profileId`, so plugins store the acting profile instead of an empty value; public routes stay anonymous.
- **A database restore now restarts the server on Windows and under systemd** — restoring a backup swaps the database after the old process exits and relaunches through the platform's own path, instead of leaving the server stopped on Windows or started outside its service unit.
- **Subtitle orphan cleanup covers sidecar caches beside films in library subfolders** — the sweep and the pre-extraction budget now count the `.reelvault-subtitles` folder next to each indexed film, not only the one at the library root, so orphaned renditions there are removed instead of leaking.
- **An SRT that quotes `[Events]` uploads as SRT** — the format check reads the timing line before the ASS event marker, so a valid `.srt` whose dialogue contains that literal is no longer refused.
- **BOM-less UTF-16 subtitles with CJK dialogue are served** — the encoding check now also reads the ASCII format structure at the file head, so a CJK subtitle without a byte-order mark decodes as itself instead of failing as unreadable.
- **Subtitle content is re-read after a media file moves** — a subtitle read that was still loading while its media file moved no longer leaves the old text in the cache; the next read loads the subtitle from the file's new location.
- **A show title no longer carries a bare episode number** - `/tv/Show/Season 1/Show - 05.mkv` is filed under one show instead of one show per episode, while marker words and real titles are kept.
- **Plugin capability reads default their paging options** — `metadata.list()` and `history.read()` without options return the default bounded page instead of throwing, and a `NaN` limit no longer bypasses the page-size caps and returns the whole catalog.
- **Plugin routes fail closed on access** — registering a plugin route without an access level is now refused instead of serving it to every signed-in account, and a route that somehow has none is reachable by administrators only.
- **Shutdown keeps its order when a step runs over time** — steps that write before the database closes now finish before later steps start even when they exceed their time budget, so closing work is no longer skipped behind a timed-out step.
- **A shared cached response no longer leaks mutations between callers** — the leader's response is copied before its headers are shared.
- **Cross-origin redirects no longer receive credentials** — the Authorization and Cookie headers are stripped by allowlist when a request follows a redirect to another origin.
- **An undecryptable backup secret is refused instead of resealed** — re-encrypting a secret that cannot be decrypted now fails with an error instead of overwriting it.
- **S3 backup listings page through every entry** — each page is capped, so a large bucket no longer truncates the listing or buffers it whole.
- **A dropped frame can no longer make a realtime resync look complete** — the replay index rolls back instead of reporting completion after a trimmed buffer.
- **A scanner prunes only roots that scanned completely** — a partially scanned root keeps its files instead of being treated as deleted.
- **A failed heartbeat flush at shutdown is reported** — the shutdown no longer resolves as if the last flush succeeded.
- **A failed watcher scan enqueue is retried** — the watcher restores its burst budget with backoff and retries after a failed enqueue.
- **The secrets file is written atomically** — the config is written to a temporary file, synced, and renamed, so an interrupted write cannot leave a truncated file.
- **Unpersisted terminal worker outcomes are kept** — a failed terminal write is requeued with backoff instead of being dropped.
- **SFTP backup listings are bounded** — the accumulated output is capped and the process is killed past the cap.
- **A playback session keeps the network profile it started on** — a later profile switch no longer moves a running session to another network profile.
- **Realtime connections that arrive during shutdown are refused** instead of being registered into a closing service.
- **Notification digest and queue windows are kept apart** — the daily quota, digest, and retry windows no longer share one counter.
- **Coalesced notification keys are forgotten when delivery fails** — a failed delivery no longer swallows the next notification with the same key.
- **S3 backups refuse redirects** — a 3xx answer from the S3 endpoint is treated as a failed target instead of being followed.
- **Every vetted address is tried** before a request gives up, instead of failing on the first unreachable one.
- **A video stream requires a video codec** — a stream declared as video without one is rejected instead of being written inconsistently.
- **Released migrations are hashed and one unreleased migration is allowed** — an edited released migration is detected by hash, and the newest migration may still change.
- **Stream bitrates are summed when the container has none** — the total bitrate falls back to the sum of the stream bitrates.
- **HDR passthrough lifts only the 10-bit gate** — other bit-depth limits are unchanged.
- **A v2 plugin with no declared hosts is denied** instead of being granted access everywhere.
- **A failed systemd-notify counts as a missed heartbeat** — the watchdog backoff now reacts to a failed send.
- **Sessions and push devices are revoked in one transaction** — a failure while removing the devices no longer leaves sessions deleted with the cache still serving them.
- **The server waits for an in-flight heartbeat before --stopping** so systemd receives the stopping notification in order.
- **Shutdown is rechecked after awaited snapshot work** so no snapshot or alert is written once shutdown began.
- **Download retention sweeps stop before the database closes** and the shutdown awaits them.
- **After a password change, sessions end even when removing push devices fails** — the cleanup runs unconditionally and the device error is still reported.
- **Disk status reads are bounded in monitoring and health** — a slow or dead filesystem is reported as unavailable instead of stalling.
- **Worker queue metrics are omitted when their source fails** instead of reporting an empty queue.
- **The filter cache never serves a value from a stale generation** — a blocking reader gets the value computed after the write it raced with.
- **The watchdog backoff is capped at the watchdog window** so the next heartbeat is never planned past the deadline.
- **A stale artifact record is deleted only after its files are gone** — a failed file removal keeps the record so the next scan retries it.
- **The artifacts storage budget and the update installer's free-space check bound their volume readings** so a dead mount reads as unavailable.
- **The shared rate limiter keeps one overflow bucket per window length** instead of inheriting another route's window, and a budget below one request is refused without spending a bucket.
- **Metrics scrapes cache the latest backup summary** for a minute and bound the read instead of listing the backups folder every time.
- **Database factory shutdown is idempotent** and a failed close can be retried.
- **Chunked library icon uploads are accepted** like the other upload routes, still capped at 256 KiB.
- **Backup folder reads are bounded** so an unavailable backups directory answers an error instead of waiting forever.
- **Directory creation is bounded** so a dead mount surfaces a failure instead of hanging every operation that creates a folder.
- **One failing connection check no longer stops the realtime revalidation** — that connection is closed for reauthentication and the rest are checked.
- **The restore marker read is bounded on boot** — an unreadable marker is skipped with a warning instead of hanging startup.
- **Abandoned backup upload staging files are swept during rotation** once they are older than a day.
- **An interrupted SFTP backup check no longer leaves a full database copy behind** — abandoned verification downloads in the backups folder are swept during rotation once they are older than a day, together with abandoned backup manifest copies from an interrupted manifest write.
- **A subtitle record is kept when its renditions were not removed** so the files are not orphaned.
- **The realtime message bucket is reset when a connection closes**, and a refused registration keeps no client state, so a churned connection cannot exhaust the limiter.
- **The manifest status cache expires and a deleted backup is forgotten** so a replaced file cannot keep a stale valid badge.
- **The write queue rejects queued writes on shutdown** instead of hanging until the shutdown timeout, and a transaction client used after its scope closed goes back through the queue.
- **An interrupted plugin install no longer leaves the unpacked package behind** — package staging folders older than a day are removed from the tasks folder when the server starts.
- **An interrupted plugin upgrade no longer leaves an orphaned rollback copy behind** — staging folders in the plugins directory are reconciled at startup against the lockfile, while a rollback point the lockfile still references is kept.
- **An interrupted plugin rollback no longer leaves the plugin without its folder or with a rollback that always fails** — a rollback that hits an error puts both packages back where they were, and a rollback interrupted by a server stop is finished or undone at startup, so the previous version is installed again or still available to roll back to.
- **An interrupted plugin uninstall no longer brings the plugin back after a restart** — the package folder is moved aside before its record is dropped, so a stop in between leaves nothing for startup to load as a manually dropped plugin.
- **A plugin rollback that fails while saving its record can be retried without restarting the server** — a failed lockfile write no longer leaves the server believing the rollback already happened, so the previous version stays available to roll back to and the next record write cannot cement a version that never reached disk.
- **An interrupted plugin uninstall restores the right package copy after a restart** — when an older set-aside copy of the same plugin is still in the plugins folder, startup puts back the newest copy instead of whichever the folder listing happens to return first.
- **A successful plugin rollback is no longer reported as failed when the replaced copy cannot be removed** — the restored previous version loads right away, and removing the set-aside copy is finished by the startup cleanup instead.
- **A successful plugin upgrade is no longer reported as failed when the replaced copy cannot be removed** — the new version loads and stays installed, and removing the old copy is finished by the startup cleanup instead. A successful uninstall likewise finishes removing the plugin's data instead of stopping at the leftover rollback copy.
- **A plugin record that reached disk is no longer reported as a failed write** — when only the directory sync after the rename fails, the stored record stands, so a rollback cannot undo the packages against the record that is already saved.
- **A second web rollback in the same server session works without a restart** — the copy displaced by the first rollback no longer blocks the second one.
- **A failed version-marker write during a server update no longer leaves the install folder without server files** — the live set stays in place and the update can be retried.
- **An interrupted backup copy to a local folder no longer leaves the database copy behind forever** — abandoned partial copies older than a day are removed by the target's retention.
- **Database checks now verify the media counters too** — a stale media or per-library total is reported by name instead of silently distorting the dashboard totals until the next rebuild.
- **A server rollback no longer deletes the bundled ffmpeg** — rolling a `-full` install back to the previous version keeps its `bin/` tools, which an update deliberately leaves in place, and a rollback point whose files never arrived is refused instead of discarding the live version.
- **Profile and download reads honour `fields` again** — asking for a subset of fields on the profile and download lists and reads answers the projection instead of a validation error.
- **A server update on Windows can be rolled back** — the previous version is recorded like on other platforms, and rolling back restores it from the post-exit script instead of leaving the install without a server.
- **A Windows update keeps the bundled ffmpeg in place** — updating a `-full` install on Windows no longer moves its `bin/` tools out of the install root.
- **A failed Windows server update no longer leaves a false rollback point** — the previous version is recorded only when the post-exit swap actually runs, so a failure while the update is still staging cannot make a later rollback restore older files than the recorded version names.
- **A rollback is offered only when the previous version is really on disk** — a version marker without its backed-up files no longer passes the preview, so the refusal comes as a validation answer before any job, history row or audit entry instead of a failed rollback.
- **Pinning or hiding a title that does not exist answers 404** — the Continue Watching pin and hide routes now refuse unknown titles like the state patch does, instead of answering success and storing a pin for a title that is not in the catalog.
- **A Windows update stopped midway no longer offers a rollback to a mismatched version** — the post-exit script deletes the previous version's marker before it swaps any folders and records the new previous version only when every folder move succeeded, so stopping the script mid-swap cannot leave a marker describing partly swapped folders.
- **Removing the pin of a title deleted from the catalog now succeeds** — unpinning answers 204 and clears the stored pin, including for a state patch that only removes the pin, instead of answering 404; deleting a title from the catalog also prunes its pins from every profile.
- **Errors always carry a catalogued code** — a `DomainError` now refuses a code outside the SDK catalogue instead of answering with only its category, and a plugin access denial whose code is not catalogued is reported as the generic plugin denial.
- **Media-file search covers edition, quality tag and source** — `GET /media-files` `q` and `fileName` now match the file's edition, quality tag and source (case-insensitive for ASCII; wildcards literal) in addition to its name, path and id.
- **Signed notification webhooks authenticate their timestamp** — the `x-reelvault-timestamp` header now carries Unix seconds instead of milliseconds, and the signature covers `<timestamp>.<body>`, so changing the timestamp invalidates the signature; receivers should verify the seconds timestamp together with the body.
- **Registering a handler for an unknown plugin operation is refused cleanly** — an operation id outside the catalog, inherited names such as `__proto__` included, now answers `plugin.operation_phase_unsupported` instead of crashing the registration with an internal error.
- **Querying or running an unknown plugin operation answers cleanly** — asking whether an operation outside the catalog has handlers now answers false, and running one refuses with `plugin.operation_phase_unsupported` instead of crashing with an internal error; inherited names such as `__proto__` included.
- **A plugin service registered without an implementation is refused** — `services.provide` with a missing implementation now answers `plugin.service_contract_invalid` instead of registering an empty service that later reports as incompatible; asking for that service afterwards answers `plugin.service_missing`.
- **Two-factor enforcement covers every session path** — existing sessions, API keys, registration and quick-connect now check the 2FA policy, changing enforcement revokes sessions of accounts that no longer qualify, and disabling 2FA under enforcement is refused instead of locking the account out.
- **Per-user session idle timeouts now expire** — session policy columns are returned by the auth layer, activity is recorded only after the policy passes, rejected sessions are deleted and open realtime sockets revalidate the same lifetime, idle and 2FA rules.
- **A locked PIN profile fails closed everywhere** — an admin acting under a PIN-locked profile loses admin routes, admin data fragments, plugin manifests and action hints, profile management requires an active profile on gated accounts, quick-connect records the session's profile lock, and switching profiles reconnects realtime sockets.
- **PIN and login brute-force counters are accurate** — the PIN attempt is reserved before the asynchronous hash check, legacy plaintext PINs are hashed on first successful use, failed-login and 2FA counters count only failures, reset after success and rejected attempts no longer fill the account ceiling, and the route multiplier leaves auth buckets fixed.
- **Dead auth rate-limit configuration is gone** — the unused Better Auth limiter settings and env switch that never ran behind `auth.api.*` were removed, while the nginx sample now forwards `X-Forwarded-Proto` and cookie clears keep the configured Domain.
- **A full rate limiter no longer lets one route exhaust another's budget** — overflow buckets are kept per route scope and window, so filling one bucket pool cannot block login or another route.
- **Session metadata and cookie domain follow every flow** — quick-connect, plugin and Better Auth-created sessions backfill IP and user agent, and 2FA, setup and profile cookie responses apply the shared cookie domain.
- **Subtitle metadata and subtitle lookup follow profile access** — reading a subtitle record and searching subtitle providers now apply the same rating ceiling, playback block and plugin access policy as the media itself.
- **Continue Watching writes refuse titles above the profile's rating ceiling** — pinning, dismissing or hiding a title the profile may not see answers 404 instead of storing state.
- **Read-only API keys are offered no admin permissions or actions** — permissions, navigation, action hints and download actions now match what the key can actually do.
- **Playback session subroutes hide another profile's session with 404** — every playback session endpoint now answers the same not-found as the session read instead of 403.
- **Offsite S3 backups refuse a public plain-HTTP endpoint** — the database copy and the S3 secret can no longer leave the host in clear text; an endpoint on the local network may still use HTTP.
- **Plugin configuration secrets are sealed at rest** — values of declared secret fields are encrypted on disk with the server's master key and opened for the plugin that owns them; existing plaintext values keep working and are sealed on the next save.
- **Generated reverse-proxy snippets are complete** — the nginx snippet forwards WebSocket upgrades, pins modern TLS and sends HSTS, and the Caddy snippet sends HSTS, so realtime keeps working and HTTPS deployments are not silently downgraded.
- **An existing secrets file is made owner-only at boot** — a copied or unzipped `secrets.env` that was readable by other local users is tightened to `0600` with a warning instead of keeping its loose mode forever.
- **Profile unlock tokens use their own derived signing key** — the proof that a PIN-protected profile was unlocked is now signed with an HKDF-derived key instead of the raw server secret; existing `profile_unlock` cookies are invalidated once, so the profile asks for its PIN again after the upgrade.
- **Deleting an account ends its sessions before it disappears** — the session, stream, socket and cached-principal teardown now runs before the irreversible delete, so a failed teardown leaves the account in place and retryable, and the deleted account's profile caches are dropped right away.
- **Blocking the last active administrator is refused** — the same protection as demotion and deletion now covers a block, and a currently blocked administrator no longer counts as one that remains.
- **Block reason edits are no longer dropped** — a reason sent for an already blocked account updates it, and a reason with no block at all is refused instead of answered with a silent success.
- **The blocked account filter follows sign-in** — an account whose timed block has expired is listed as active again instead of staying "Blocked".
- **Expired auth challenges are pruned** — the daily database cleanup removes expired two-factor challenges and trust cookies instead of keeping them forever.
- **Quick-connect codes die with their account or profile** — pending codes of a deleted account or profile are dropped, and redeeming a voucher whose profile was deleted signs in without that profile instead of setting a cookie for one that no longer exists.
- **A 1.6 password reset gets the 1.6 answer** — `POST /admin/users/:id/password` answers `{ success: true }` again, matching the released client's contract instead of an empty 204.
- **CSV exports are text, not formulas** — an exported audit or history cell that starts with `=`, `+`, `-`, `@` or a tab is prefixed with an apostrophe, so a spreadsheet shows it instead of running it.
- **String settings accept only text** — a setting defined as a string refuses an object or number instead of storing its coercion such as `[object Object]`.
- **Path parameters are length-bounded** — every path segment is capped (128 characters for ids and file names, the cast token's own 1024 for cast links) and an over-long one is refused with a validation error before any lookup.
- **Shared cookies use the domain common to the UI and the API** — with subdomain sharing enabled, the cookie domain is the deepest domain both the Origin and the addressed host share, so a UI on a sibling subdomain of the API keeps its session instead of the browser dropping the cookie.
- **The last administrator's session cannot be revoked one at a time** — single-session revocation refuses the same case as the bulk revoke, so the remaining administrator is not signed out by accident.
- **An incomplete WebSocket handshake keeps the JSON error envelope** — a request to the socket path without a complete upgrade gets the standard problem details instead of a plain-text 400.
- **Access logs keep meaningful traffic** — successful health checks and metric scrapes are no longer logged, and client errors (4xx) log at info instead of warn so the errors view keeps server faults.
- **A restore marker reports what actually happened** — when the database swap succeeded and a later step failed, the marker reports the restore as completed instead of failed.
- **NFO artwork must resolve inside its own folder** — a sidecar artwork reference that leaves the folder through a symlink is ignored instead of imported into the image store.
- **Library path matching follows the platform's case rules** — on Windows and macOS a library path saved with different letter case still matches its files, so per-library settings apply.
- **A push token belongs to one account** — registering a phone's push token that another account already registered is refused with a conflict instead of silently moving that account's notifications to the caller.
- **A failed first-run setup can be retried** — when creating the first administrator fails after the account was written, the account is removed again, so the setup screen stays available instead of a server with no administrator counting as set up.
- **Health follows the configured resource thresholds** — the health check grades memory and disk with the same warning and critical percentages as the resource alerts, so a changed threshold is no longer ignored by the health endpoint.
- **Notification links stay inside the app** — a notification link must be a root-relative path; an absolute or protocol-relative URL is refused when the notification is created.
- **A cross-origin cookie request is refused before its body is read** — an untrusted-origin mutation carrying a session cookie answers the origin error even when its body is invalid or large.
- **Crash-left subtitle uploads are cleaned up** — the daily subtitle sweep removes uploaded files and manifests that no subtitle row references anymore, and keeps the referenced ones.
- **An invalid environment writes nothing** — startup refuses a bad `.env` before generating or persisting secrets, and an overridden `LOG_LEVEL` is reported instead of silently ignored.
- **An administrator cannot end their own current session from the admin panel** — single-session revocation refuses the caller's own session with a sign-out hint, the same rule as the account's session list, while every other session still revokes.
- **A login flood no longer locks the owner out** — attempts against one account past 50 in five minutes now wait 2 to 5 seconds each instead of being refused, so the correct password still signs in; the account is refused only at 300 attempts.
- **A profile security change ends its sockets** — changing a profile's PIN or policy, or editing the rules of a policy in use, closes the realtime connections of the affected profiles, so a newly locked profile loses admin-only events at once instead of at its next reconnect.
- **Password confirmations share one account budget** — changing the password, enabling or disabling two-factor and regenerating backup codes now draw on one per-account counter, so switching profiles or routes no longer multiplies the attempts a caller gets.
- **A legacy PIN starting with `$` still unlocks its profile** — only real hash prefixes (`$argon2id$`, `$2a$`, `$2b$`, `$scrypt$`) count as hashed; any other stored value is compared as plaintext instead of failing forever.
- **HSTS can be shortened or turned off** — `APP_HSTS_MAX_AGE` overrides the one-year `Strict-Transport-Security` lifetime (0 removes the header) for setups with a rotating self-signed certificate, and the remote-access proxy snippets follow it.
- **Stored secrets are bound to their field** - sealed values are written in a new payload that authenticates the field they belong to as associated data, so a ciphertext copied into another field is refused instead of decrypting; older payloads stay readable and are re-sealed on the next write.
- **Backup codes are sealed with a key of their own** - two-factor backup codes no longer reuse the session-signing secret directly: they are sealed under a dedicated key and bound to their field, existing codes keep working, and the remaining list is re-sealed in the new format after a code is used.
- **A diverging auth secret is reported at boot** - when `BETTER_AUTH_SECRET` is set both in the environment and in `secrets.env` with different values, the server warns (naming no values) that the environment wins and that the other value's sessions and sealed data stop working.
- **An empty selection still applies the row filter** - a bulk update or delete that carries an empty id list together with a primary id or filter now acts on that target instead of silently doing nothing.
- **Plugin consent views show the hashed declaration scope** - the admin grant response now carries the declared hosts, quotas, routes, providers, operations and CSP sources the consent hash covers, and manifest UI fields validate their length and pattern constraints.
- **Duplicate task trigger ids are refused** - registering two triggers with the same explicit id, or an id already owned by another registration, answers a validation error instead of silently sharing the id.
- **Backup listings stay cheap and remote backups are tighter** - listing backups reads manifest summaries without hashing every file on a cold cache, while downloads and restores still verify checksums in full; SFTP verification copies are created owner-only from the start, and staged path remapping no longer leaves a rollback journal.
- **Doctor refuses a live instance and filesystem hardening is visible** - `doctor` takes the instance lock before touching the database, a symlinked database path is refused instead of chmod-following the link, and a failed permission tightening is logged once per path.
- **Proxy, discovery and auth URL defaults follow the deployment** - generated nginx snippets redirect HTTP to HTTPS, carry the upload body limit and support an `APP_PUBLIC_URL` path; LAN discovery advertises HTTPS with `APP_SECURE=true`; ordinary requests prefer trusted forwarded headers, and Better Auth derives its base URL from `APP_HOST`/`APP_PORT` when no public URL is set.
- **Profile, catalog and upload reads enforce their boundaries** - another account's profile reads as not found, a company's title list applies the active profile rating ceiling, upload body limits include multipart framing, marker import accepts its full 10 MB body, and CORS preflights cache for ten minutes; unknown configuration keys and production benchmark overrides are warned about instead of ignored.
- **Plugin directories and caches resolve deterministically** - duplicate plugin directories keep the alphabetically first package, unsupported directory names are skipped with a warning, and manifest/lockfile caches notice same-size rewrites; deleting an account or profile cancels in-flight downloads and removes their files at once.
- **Streaming, metrics and admin errors are bounded** - segment requests extend the request idle timeout like playlists, `/metrics` proxies through the bundled nginx config, each metrics source is time-limited, non-finite gauges are omitted, slow queries are exposed, resource-metric cleanup runs hourly, and admin user update/delete declare their conflict responses.
- **New releases can use the curated changelog section** - the release workflow publishes the matching CHANGELOG section with generated notes only as a fallback, and the server publishes `/.well-known/security.txt` beside a repository security policy.
- **Plugin storage enforces its key limit** - writing a new key after the SDK's maximum answers `plugin.storage_quota_exceeded` with `{ maxKeys }`, while overwriting, updating and deleting existing keys still work.
- **Subtitle source paths are validated** - creating or updating a subtitle with a `sourcePath` accepts only a file in the managed subtitles folder or a matching text sidecar beside the video of an active library, refusing arbitrary files with `subtitle.source_invalid`.
- **Account deletion announces its cascade** - deleting an account emits an awaited `profile.deleted` event for every profile the cascade removes before the awaited `user.deleted` event, so plugin handlers can clean up after each profile.
- **Error problem types cover the catalog** - every catalogued error code now maps to `https://reelvault.org/problems/<code>` instead of falling back to `about:blank` based on prefix/suffix guesses.
- **Remote-access diagnostics follow the real URL and proxy settings** - the public URL scheme and path are parsed for HTTPS and health checks, a failed reachability probe reports whether TLS or the network failed, an undeclared proxy behind a loopback bind is flagged in the quick tier, and legacy artwork uploads are capped by `images.maxUploadBytes`.
- **Maintenance stays within its limits** - update prechecks count the existing `.previous` tree before measuring free space, database restore path remaps rewrite subtitle, image, scan-finding and blocked-path paths too, log bundles keep the newest tail of an oversized log instead of omitting it, malformed legacy artwork multipart answers `400` instead of `500`, and the setup POST route answers at `/v1/setup`.

### Performance

- **Artwork manifest updates read and write the file once** - a warm write drops from 93 to 48 µs and an unchanged manifest is no longer rewritten.
- **Continue-watching pin sweeps batch their statements** - pruning 10 pins takes 2 statements instead of 21 (498 -> 62 µs).
- **Unused sidecar directories are removed concurrently** - 8 folders take 20.5 ms instead of 81.3 ms.
- **Keyset list pages seek the index instead of scanning** - DESC pages are 3.1x faster at 1,000 rows and 30.1x at 15,000, ASC 20.2x at 9,000, with identical pages including NULL and tie cases.
- **Worker backlog maintenance hands the event loop back between pages** - max event-loop gap drops from 228 to 60 ms on resume, 106 to 6.5 ms on purge, 326 to 4.3 ms on trim and 150 to 7.5 ms on terminalize (wall time +3 to +66%).
- **Streaming ffmpeg reads are paced to realtime with an initial burst** - a 21-minute remux no longer copies the whole file in half a second: temp disk at 60 s drops from 402 to 16 MiB (remux) and 113 to 4 MiB (transcode) with byte-identical output; transcode CPU +12.9%, and FFmpeg older than 6.1 keeps the unpaced behavior.
- **Sidecar XML parsing uses Bun's native parser** - a 512 KiB NFO parses in 2.3 ms instead of 24.5 ms (10x) and the sidecar parse pool turnaround drops from 61.7 to 14.1 ms.
- **Log lines are gated and batched before crossing the plugin worker bridge** - a disabled line costs 10 ns instead of 409 ns, a batch is 115.7 ns/line, health-request logging 49.6 -> 0.8 ns (the quiet check runs first), the per-record context meta is cached (74.3 -> 13.8 ns), and a cast-link prefilter skips the regex on non-cast paths.
- **The live-session log summary yields between files** - the admin archive build no longer decodes, splits and regex-scans 64 MiB in one block: max event-loop gap 24.3 -> 4.6 ms (newline-heavy) and 5.7 -> 3.5 ms (CR-heavy), with identical archive bytes.
- **Bulk cancellation and retention cleanup hand the loop back between chunks** - max timer gap 214 -> 29.5 ms at 16k rows and 1,479 -> 32.8 ms at 100k for cancellation, retention 993 -> 267 ms with identical rows deleted, and a repeated progress report skips the clock read (32 -> 3.8 ns).
- **Long subtitle decodes, marker exports and wrapped analytics stop blocking the server** - the 20 MiB legacy subtitle decode max gap drops 57.6 -> 4.0 ms, a 50k-marker export 7.5 -> 2.0 ms, wrapped analytics 56.7 -> 40.1 ms (hydrated rows 2,500 -> 5 per type), and the analytics worker idle-terminates after 120 s instead of retaining ~51 MiB.
- **The artifacts budget gate resolves its volume ancestor once per 30 s** - a path->ancestor memo turns 1,200 stats per 300-write burst into 1, wall 13.57 -> 2.13 ms (the statfs reading was already cached); an expired API-key cache entry is also dropped on the expiry branch.
- **Small hot-path wins in the plugin limiter and live-session logs** - the limiter waiter queue is a moving-head FIFO (10k queued acquirers 0.53 -> 0.31 ms) and the live-session log uses TextEncoder instead of a dynamic fflate import (first call 6.19 -> 0.058 ms, identical bytes).
- **Array responses compress, static assets clone a prebuilt Response and a HEAD 304 carries no length** - top-level JSON arrays use the same compression path as objects (a 40,539 B array -> 2,775 B gzip), the enumerated static handler clones instead of rebuilding (~1.9x per asset response), and a HEAD 304 no longer reports `Content-Length: 0` (RFC 9110 8.6).
- **API-key authentication compares expiry as epochs on a cache hit** - no Date allocation before the lookup (~113 -> ~30 ns/op), with the same strict boundary; realtime empty frames and the drop streak, and the worker bridge's own property walk, are now pinned by tests.
- **Keyset pages use the index range and genre/library filters switch to EXISTS** - the row-value cursor makes deep pages O(limit) instead of O(position) (synthetic position 190k: 4.45 -> 0.0036 ms; real metadata page: 0.150 -> 0.011 ms), genre and library pages drop 1.06 -> 0.060 and 4.50 -> 0.82 ms where EXISTS wins (rare values trade ~0.5-0.9 ms), and the group list is cached for 10 s.
- **Retention and progress writes stop blocking the loop** - the daily cleanup runs in guarded chunks with a loop yield: max timer gap at 100k jobs 812.0 -> 245.3 ms, and a 32-entry progress batch issues 34 UPDATEs instead of 64 (same final percent); a failed terminalize backs off one grace window.
- **The orphan subtitle sweep walks each root once and rendition deletes stop probing** - one merged walk halves readdir/stat of the daily job (204 -> 102 calls, 7.95 -> 2.31 ms on a 100-sidecar fixture) and a tri-state delete removes 2 stats per deleted rendition; the dead hasCachedSubtitleVtt export is gone.
- **Plugin loading scales with the number of plugins** - UI manifest tags are memoized and the auth-provider/service buses are listed only when the manifest declares them: registry load 1.8-2.2x and the no-contributes reconcile 123-406x faster at 50/100 plugins, with identical registries.
- **An update overlaps its pre-update backup with the download and leaves the discard cleanup off the boot path** - time-to-swap 874.5 -> 471.8 ms with a throttled download; boot cleanup of a 5,000-file discard tree 15.03 -> 0.01 ms before listen; the swap path makes 20 fewer filesystem calls.
- **Analytics, insights and wrapped compute off the main thread** - the aggregate-over-plays queries run in a worker with a read-only connection mirroring the server pragmas: max event-loop delay 89.4 -> 1.6 ms (analytics), 98.1 -> 2.1 ms (insights), 99.8 -> 1.8 ms (wrapped), with identical DTOs and equal compute wall.
- **Plugin event dispatch is ~2.3x faster and bounded globally** - synchronous handlers are called inline instead of through a concurrency pool (N=50: 7,770 -> 3,374 ns) and one shared semaphore caps in-flight handler bodies at the IO budget (1,600 -> 16 under a 100-publish burst).
- **Discover snapshots and marker imports no longer stall the server** - the snapshot read/validate runs in a worker (max event-loop gap 4.71 -> 0.07 ms on a 466 KB snapshot) and the marker NDJSON parse yields every 2 ms (34.55 -> 1.09 ms for 50,000 lines), for +0.6/+1.9 ms of wall time.
- **Artifact reads and list rows stop repeating work** - a sidecar sprite GET drops from 2 statements to 0 warm (0.11-0.13 -> 0.028-0.032 ms) through a bounded artifact-row cache and a generation-keyed library-paths cache, and the list/by-id routes hoist or thread values they already have (adminFragments once per page, the profile policy once per GET).
- **The update disk check walks the previous tree once per swap state** - the guard memoizes its walk per install root and swap signature (**15,000 -> 5,007** stats and 140.8 -> 45.9 ms across one preview+confirm flow), overlaps the independent reads, aborts the walk on deadline, and also checks the disk that holds the downloaded archives.
- **The log and diagnostics bundles zip with the native archive** - fflate's JS zip is replaced by `Bun.Archive` at the measured level 6: diagnostics 41.1 -> 2.9 ms (14x), 36 MiB of logs 567.8 -> 20.7 ms (27x), and the archives are 19-28% smaller.
- **An explicit HEAD route no longer reads the whole GET body** - the Elysia HEAD wrapper re-dispatched to GET even when a HEAD route existed: a 64 MiB file HEAD drops 5.7-6.1 ms -> ~0.006 ms with **0 bytes pulled**, and the cached list route stops draining its body too.
- **Worker progress batches into one write per second and enqueues commit once** - 32 executions over 60 s: 1,920 write transactions and 1,980 WAL frames -> 60 and 120 (40.1 -> 19.8 ms of write time); 1,000 single enqueues 2,000 -> 1,000 transactions (192.1 -> 114.7 ms); the admin operation-jobs count is cached for 10 s.
- **Compressed and cached responses skip a redundant text scan** - the byte-length gate uses the code-unit length as a lower bound and only measures exactly when it matters: 512 KiB responses 31.6-33.1 -> 23.7-25.2 us in the response cache and 32.7-34.2 -> 28.7-30.2 us for compression (an oversized multibyte body pays one encode instead).
- **Bulk queue cancellation no longer blocks the event loop** - chunked transactions cut the max stall from 156 to 7.8 ms at 16k rows (1,002 -> 14 ms at 100k) at the cost of a longer total (+20% / +80%, the price of releasing the write lock between chunks).
- **Realtime fan-out stops allocating per member and pongs are memoized per millisecond** - the pong builder is ~30x faster (20M pings 2.25 -> 0.07 s) and room sends drop 15.4 -> 6.4 ms per 20k (fan-out wall stays within noise; one array per member is removed by construction).
- **Conditional ranges and cached responses do less work** - a Range request with a stale `If-Range` validator now returns the full 200 instead of stitching bytes from two file versions, and cache hits clone a memoized Response: the response-cache bench moves 310k -> 323k req/s at concurrency 1 and 351k -> 372k at 50.
- **Credential detection scans the cookie header once** - the session-token extraction answers the credential question instead of a second regex pass: -12-14% on authenticated cookie requests and -28-57% on cookie-bearing unauthenticated ones (the match-session cell stays within noise), with the per-request cookie scheme memoized.
- **The recommendation census no longer stalls boot** - the 10.1 MB snapshot is read, parsed and built in a worker while boot continues: the largest census stall drops 48.8 -> 7.4 ms (event-loop lag p95 49 -> 7 ms), boot->listen 1039 -> 964 ms and the first request stays flat instead of +51.5 ms; a worker failure falls back to the synchronous load.
- **`unwatchedFirst` pages no longer scan the whole metadata table** - the sort is a UNION ALL partition of the base order instead of a CASE prefix that forced a temp B-tree: 1.04 -> 0.15 ms at offset 0, 4.83 -> 0.58 ms at page 42 and 6.30 -> 1.37 ms at limit 500/page 3 (5,102 titles), with identical rows and totals.
- **Subtitle pre-extraction resolves each media path once and resumes where it left off** - a pass over repeated tracks of one file drops from 1595 to 888 confined-path resolves (pass wall median 397 -> 239 ms, provisional on a loaded host) and the candidate walk now continues past the cached prefix instead of re-scanning it forever (second pass 2000/0 fetched/extracted -> 400/8, reaching tracks beyond the first 2,000); the extracted VTT set is identical when the library is run to exhaustion.
- **Provider artwork writes its manifest once instead of three times** - poster, backdrop and logo records go through one batch flush: **3 -> 1** durable manifest writes and 6 -> 2 fsyncs for one replacement, 12.09 -> 4.11 ms on local NVMe (more on SD/NAS where an fsync is ms-scale); the final manifest bytes are identical.
- **Playback start and the combined session include read less** - the subtitle-delay lookup reuses the title id the request already loaded (**1 -> 0** statements, 0.054 -> 0.0045 ms) and `include=transcode,diagnostics` builds both from one analysis and one duration (**6 -> 4** statements, 2 -> 1 playlist stats, 0.128 -> 0.087 ms).
- **By-id fragments and playback start skip the existence re-read** - empty artifacts/chapters fragments no longer re-check a row the request already loaded: `GET /media-files/:id?include=artifacts,chapters` **6 -> 4** statements (0.433 -> 0.330 ms) and `POST /playback-sessions` **3 -> 2** (0.232 -> 0.202 ms); if a row vanishes between the proving read and the fragment, the empty fragment now answers `[]` instead of 404.
- **The 1.6 playback-view refusal answers with one joined read** - identity and title rating resolve in a single statement before any content read: a refused restricted profile runs **2 -> 1** statements (median 42.1 -> 30.4 us), an allowed guard **2 -> 1** (22.6 -> 17.6 us) and the full allowed view **4 -> 3** (273.0 -> 265.8 us), with the unrestricted control unchanged; responses byte-identical.
- **The ffmpeg capability probe is cached across boots** - the result is keyed by the ffmpeg binary identity, kernel, platform and GPU device nodes and revalidated before use: a warm boot skips the 125-136 ms probe, boot->listen **794 -> 645 ms** on the dev catalog; a changed binary, kernel or GPU forces a full probe, and a failed revalidation always re-probes.
- **Long-request timeouts no longer stick to idle connections** - the 255 s raise for playlist/segment responses is restored in a finally: an idle keep-alive socket closes at the configured idle timeout (probe with a 2 s idle: **8.0 -> 4.0 s**) while a long request still gets its full 255 s.
- **Startup-trigger jobs run after listen instead of blocking boot** - the scheduler first pass (~8 ms here, 3-109 ms on slower catalogs) is deferred and drained at shutdown, and a failed first pass retries on the next tick instead of exiting; no measurable boot win on the dev catalog (paired -0.3 ms / +3 ms rerun, noise).
- **The OpenAPI document is not retained for the process lifetime** - boot primes the plugin generator and keeps only the serialized spec: ~44k fewer objects and ~2 MB less heap, RSS median **216 -> 205 MB**, first request 9.2 ms instead of 63.2 ms unprimed.
- **The fetch boundary is a pure extracted wrapper with its invariant pinned** - no lint-clean reproducible win was found (the faster `.then` form is lint-banned), so the one-ALS-enter-per-request rule is now a test.
- **Realtime sockets get explicit transport bounds** - 8 MiB backpressure with close-on-limit and a 16 KiB inbound cap: a stuck client is closed at **8.0 MiB instead of 16.0 MiB** (RSS +12.5 vs +20.3 MiB), a normal client still gets 200/200 frames.
- **Notification webhooks deliver per-recipient lanes in parallel** - a keyed pool keeps the per-recipient order: 10 recipients x 5 events **505 -> 153 ms** (3.3x); production has one webhook target, so the pool degenerates to one lane today.
- **A lone stream gets more encoder threads** - the split divides by two instead of three (min 1, cap 8): a 720p lone encode drops **2.79 -> 1.26 s (-55%)** with flat CPU, while four concurrent streams keep their share.
- **Decoder threads are budgeted too** - the input side gets the same split budget as the encoder: decode parallelism on four streams fell from 3.2 to 1.0 cores with the same total CPU and identical decoded output.
- **Downloads yield to playback** - download concurrency is the shared software-transcode limit minus active streams (floored at one): four streams plus downloads finish **39% sooner** (7.1 -> 4.3 s).
- **Scheduler startup no longer waits for the backup hash** - the newest backup is hashed after listen instead of blocking boot: **2,056 -> 1,228 ms** to ready on a 1.1 GB catalog, with the same heartbeat timestamps.
- **Admin audit uses the session identity instead of re-reading the actor** - one statement per audited operation instead of two: **112.5 -> 72.1 µs** (paired median 44.1 µs, noisy; the audit ~5 µs was understated).
- **The trickplay manifest upgrade stops rescanning once it is provably done** - the marker advances only when every remaining skip is a pre-path-keyed layout: steady boot **~174 -> ~37 ms** on a real catalog, the first boot upgrading the same 1,908 manifests, and degraded catalogs deliberately keep rescanning.
- **The XML parse threshold scales with the boot speed factor** - a 202 KiB NFO document drops its event-loop stall from **~19-21 ms to ~1.3-1.9 ms** on a 0.35-core host (about +2 ms wall), with identical parse output.
- **Account-password hashing shares the capped crypto slot** - scrypt queues behind the same two-slot limiter as PIN hashing: 4 concurrent hashes peak at **301 MiB instead of 533 MiB** (OWASP parameters unchanged), taking two waves (~403 ms instead of ~228 ms).
- **A refused Host logs one warning per window instead of one per request** - 1,000 refusals produce **1 record** instead of 1,000, with the same response and rate-limit accounting.
- **Backward iterations use index loops instead of reversed copies** — the trickplay migration/rollback, installer restore and plugin after/around chains no longer materialize a reversed array (n=120: **275 → 125 ns**, ranges disjoint), with the same visit order.
- **Image downloads start the existence check while the directory is created** — the two independent file-system awaits overlap: **24.0 → 15.1 µs** per download.
- **Download claims reuse one database client** — the client is fetched once per statement builder: **10.6 → 3.9 ns** for the pair, with identical SQL text and parameters.
- **Field-configuration cache hits return the cached object** — **19 → 4 ns** per hit instead of rebuilding a wrapper.
- **XML text extraction appends in place** — 50 items **681 → 362 ns** (−47%), same order and element shapes.
- **Media-file chapter maps are filled directly** — one Map and one pair array fewer: ~**0.65 µs** saved on the map mechanics (the full call is GC-dominated).
- **Cron matching compiles each expression once** — the derived value sets are cached per expression: `*/5 * * * *` **9.9 → 6.3 ns** and `30 3 * * 1` **2.7 → 0.47 ns** per match.
- **Worker stats mappers assign fields directly** — the contract mappers drop the intermediate source object and keys array: **513 → 265 ns** and **265 → 164 ns**.
- **Admin user updates map the profile once** — **146 → 82 ns** per update.
- **Control-character scanning walks code units instead of code points** — 40 mixed calls **21.8 → 6.4 µs** (≈3×; a reviewer replica measured 2.6×), with identical answers across every code point, astral characters and lone surrogates.
- **Row-count filter signatures are built in one loop** — **95 → 35 ns** per signature (−64%), with the same key order and the same dropped-key collisions.
- **Page envelopes are built as one literal** — **27 → 9 ns** per list response, with byte-identical JSON and key order.
- **`mapConcurrent` short-circuits a single item** — **252 → 106 ns** at n=1 (n≥2 unchanged), keeping the mapper's rejection identity and the abort reason.
- **Epoch timestamps serialize from a constant** — **47 → 4 ns** on the placeholder branch, with the same ISO output for every input.
- **Worker claim rotation builds no intermediate arrays** — the rotated candidate order is walked directly: **222 → 115 ns** per claim pass.
- **Episode queues count completed episodes without a filtered copy** — **363 → 172 ns** per 100 episodes.
- **Worker pool drains select their targets without materializing arrays** — **808 → 403 ns** per drain at 32 running workers.
- **Detail payload relation fields are assigned once instead of spread** — **533 → 116 ns** per append, full hydration 8.4 → 7.2 µs.
- **Session validity builds its unusable set in one pass** — **130 → 90 ns** per sweep.
- **Season progress reuses the season rows it already loaded** — the visibility check no longer selects them a second time: one statement fewer, an indicative **6–9 µs** per 24-id page, with the hidden-profile refusal unchanged and pinned.
- **History statistics read the same rows in one statement instead of three** — totals and both top lists are identical (no measured wall change).
- **The robots header is stamped once** — the HTTP boundary only sets it when the value differs: **39 → 26 ns** per response.
- **Backup target names sort newest-first in one pass** — a direct descending comparator replaces sort-then-reverse: **2.85 → 1.29 µs** per sort (−55%).
- **Heartbeat pruning no longer materializes the pending keys** — **71.6 → 8.6 ns** per prune at 8 pending sessions.
- **Collection, recommendation and playlist reads allocate less per call** — actions are computed once, recommendation ids are built in one array and playlist titles are iterated without a merged copy; each is sub-µs and within noise.
- **The orphan sweep runs its listing and row read at once** — the two independent reads overlap instead of running one after the other: **388 → 356 µs** per sweep (−8%).
- **Season and episode details with images stop re-reading their row** — the image is resolved from the row the answer already carries: seasons **51.2 → 24.9 µs** (−51%) and episodes **29.9 → 16.7 µs** (−44%), one statement fewer each.
- **Episode pages hydrate without a per-row rest-spread** — an explicit field pick replaces the spread that stripped ordering facts from every row: **237.2 → 151.9 µs** per 480-row page (−36%), byte-identical page JSON.
- **Library details with paths and health read the paths once** — the health check reuses the path rows the detail answer already loaded instead of selecting them again, removing one statement per request (warm 4 → 3, cold 6 → 5) with byte-identical responses.
- **Thrown 4xx responses log through the fast access line** — the 4xx record drops **3,432 → 672 ns** (−80%) by reusing the fast path that writes the same fields and values, instead of the full pino path.
- **Access log lines are written straight from the encoder** — a 282-character line encodes in **142 → 66 ns** (−54%) because the coalescing stream holds `Uint8Array` instead of re-wrapping a string in a `Buffer`.
- **The quiet-path check is two comparisons instead of two regexes** — **31 → 7 ns** per successful request (−76%), with the same set of quiet paths.
- **Error logging skips its payload work when the level is disabled** — a disabled error record drops **9,295 → 677 ns** (−93%); the combined sanitize walk was measured slower and not adopted.
- **A disabled level no longer builds its pino child** — a per-call logger drops **132 → 25 ns** (−81%) when its level is off.
- **Auth-session expiry sweeps are paced by the next known expiry** — the streaming reaper sweeps once a minute instead of on every 10-second tick and immediately when a tracked session can expire: ~214 → ~52 µs of sweep work per minute (6 → 1 sweep) on a 1.1 GB catalog, with the same ended-session set and explicit revocations still released immediately.
- **Artifact serving stats each file once** — the existence probe and the size probe are one bounded stat (a second only when the resolved path differs), **11.3 → 8.7 µs** per probe pair (−23%) and **23.9 → 21.4 µs** for a sprite serve (−10%), with identical served outcomes for missing, directory, zero-byte, unicode and confined/escaping symlink paths.
- **Log records and key redaction do less per call** — the log context is read once and no meta copy happens when there is none, and the sensitive-key check prefilters on a separator-collapsed substring before splitting: sanitizing a 9-key object drops **1.60 → 0.73 µs** (−54%) and a full log record **−38…−40%**, with byte-identical sanitized output over 59 keys × 4 values and 7 nested payloads, every previously redacted spelling still redacted (including unicode case-folding forms like `piİn`).
- **The docs-page hook no longer taxes every request** — the robots-meta injection is a synchronous hook that creates a promise only on the docs page, saving a paired **37.2 ns** per ordinary request; the docs page and the spec stay byte-identical (real dispatch difference is within routing noise).
- **Analytics distributions sort without a second copy** — the grouped values are sorted in the array already built from the iterator instead of being copied again, removing one 18k-element copy (≈60 ns typical, ≤11 µs under GC) from a sort-dominated compute; output byte-identical, no reproducible wall change across harnesses (paired confidence intervals include 0).
- **Subtitle path keys are hashed once** — resolving a subtitle directory drops **787 → 355 ns** for a global cache (sidecar 279 → 75 ns) because the key is computed once per chain and only when the sidecar branch is not taken, with identical keys, directories and paths.
- **Content-rating lookups build their map without pair arrays** — the 500-entry lookup build drops **30.9 → 22.2 µs** (−28%) by setting entries in a loop instead of materializing a pair array per id, with identical maps (last-wins on duplicates).
- **Playback progress aggregates with fewer allocations** — a 480-row progress compute drops **211 → 194 µs** for a movie (−8%; series 297 → 275 µs) by building the row map and status object in single loops instead of intermediate arrays, with identical output.
- **Library health lists skip unread statistics** — a cold health page drops **5.65 → 0.57 ms** (−90%; with paths 9.82 → 5.63 ms, −43%) because the health fragment loads only the paths it reports instead of also computing per-path statistics.
- **XML documents skip the DTD scan when they cannot contain a declaration** — a 2.2 MiB inline parse drops **0.247 → 0.059 ms** (4.2×) because the entity/DTD guard first checks for the literal `<!`, with identical verdicts on 200,022 inputs.
- **Admin session summaries aggregate in SQL** — the activity summary drops **12.66 → 4.32 ms** for 25,000 session rows (500 rows 0.34 → 0.21 ms) by grouping per user with the policy window as a SQL CASE instead of loading every session row.
- **Backup uploads avoid copying every chunk** — a 50 MiB restore upload drops **14.1 → 11.7 ms** because the parser hands the request-body chunks to the multipart parser as views instead of copying each one, with identical assembled bytes and error responses.
- **Boot does less work** — the trickplay boot pass drops **48.6 → 41.1 ms** (−7.5 ms) by reading the changed-row count instead of materializing 16k returned ids, and the SDK shim leaves an unchanged file untouched.
- **Images reuse one sharp load and one owner read** — a sharp operation drops **3.58 → 0.022 µs** and a poster/backdrop/logo batch **95 → 57 µs** (season **23.3 → 8.4 µs**, episode 22.0 → 8.2) because the module import and the owner row are resolved once, with identical metadata, targets and stored rows.
- **Legacy identity rewrites forward the request body untouched** — a 190 KB legacy write drops **204 → 20 µs** (~90%; a small 124 B body 4.2 → 2.9 µs) with byte-identical forwarding.
- **Discover scores each candidate once** — a profile build at 60 seed themes drops **7.81 → 4.47 ms** (43%; 2.60 → 1.45 ms at 20, 1.24 → 0.77 at 10) because the closest seed computed for the similarity scale is reused by the scorer instead of being recomputed per candidate.
- **The web entry is served gzipped** — the SPA entry drops **2,702 → 933 B** (−65.5%) per navigation, precomputed once per index change and negotiated via `Accept-Encoding`/`Vary`, with the identity ETag kept and no per-request CPU cost.
- **Trickplay generation no longer stalls the server per file** — the cooldown check is in memory instead of rewriting the whole backlog: per finished file **84.5 ms → ~0** of synchronous SQLite work (17.67 MiB WAL → 0), with one 87 ms postpone pass at boot.
- **Folder-first browsing reads a stored column** — a catalog page drops **54.9 → 0.19 ms** (~290×; library-filtered 23.5 → 6.0 ms) because each title's folder is kept in a column with an index instead of a correlated subquery, backfilled in the migration (~114 ms once).
- **Subtitle pages are served from an index** — the default subtitle page drops **2.0 → 0.008 ms** (offset 24,000: 9.5 → 0.36 ms) and common text filters 3.6 → 0.055 ms; one bounded trade: a text filter that matches nothing is ~0.8 ms slower.
- **Notification delivery lists no longer sort in a temp B-tree** — the due list drops **0.52 → 0.37 ms** (−29%) and the digest group page **0.93 → 0.64 ms** (−31%) with the sort columns in the indexes.
- **Plugin JSON bodies are parsed once** — a plugin dispatch of a 64 KiB JSON body drops **694 → 345 µs** (~half; 4 KiB 33 → 18 µs, 512 KiB 5.75 → 2.87 ms) because Elysia's already-parsed body is reused instead of decoding and parsing the raw bytes again, with identical values in every content-type case.
- **Worker dedupe lookups use the active index** — a dedupe lookup on a 16k-job backlog drops **1,787 → 16 µs** (~112×; a 500-pair fetch-back 220 → 4.0 ms, ~55×) by matching literal statuses and grouping the fetch-back per worker, with identical rows in every scenario.
- **Backup retention reuses the upload's verification** — a retention pass over a 64 MiB backup drops **38.1 → 0.06 ms** (−99.8%) because the newest copy is not re-hashed (and SFTP/S3 no longer re-download it), with identical deletion sets in every scenario.
- **Download quota checks read a covering index** — the per-profile storage SUM drops **1.46 → 0.09 ms** (16×) at thousands of downloads because the profile-status index now carries the size, with the count/claim plans unchanged.
- **Recently-added lists use the covering index after the daily maintenance** — the `recentlyAdded` page drops **1.64 → 0.49 ms** (−70%; library-filtered 3.57 → 2.57 ms, genre 0.68 → 0.52 ms) because the daily pass now fully analyzes `metadata` instead of sampling inside the first type (+4.4 ms once a day).
- **Parent image variants are found at the first probe** — a derived image request drops **16.7 → 2.8 µs** (8 → 1 file probes; 17.5 → 4.9 µs when two wider variants exist), with the same selected width, cache key and files in every case.
- **Similar titles are ranked once per window, not per request** — a repeat similar-titles read drops **5.7 → 0.49 ms** (11×; the compat details card 5.65 → 0.39 ms) now that both callers share the per-title window; the first read pays ~0.7 ms more.
- **Episode progress seeks the episode's files by the episode index** — a single-episode progress read in a large series drops **0.075 → 0.015 ms** (5.1×; 4.5× on a multi-file episode, still 1.4× on the smallest title) instead of walking every file of the title.
- **Playlist pages compute their counts once** — at 5,000 items a default playlist page drops **6.3 → 3.2 ms** (−50%; kids policy **9.7 → 5.8 ms**, type-filtered **13.9 → 9.9 ms**) by sharing one visibility expression across rows and aggregates and reusing the totals aggregate when no filter narrows the list, with identical counts, rows and totals in every scenario.
- **Episode pages stay limited when the default order is already the SQL order** — a series list no longer loads every episode to slice one page: a 480-episode series page drops **0.533 → 0.132 ms** (4×), with identical pages, cursors and totals.
- **Completing a title skips the progress read when no list auto-removes it** — a completion on a 480-episode series drops **1.88–1.92 → 0.32–0.36 ms** (−82%) by probing an indexed flag first, with identical deletes, events and responses; when a list does auto-remove, one extra probe (~0.1 ms) is paid.
- **Season progress seeks each episode's files by the episode index** — `GET /v1/seasons?include=progress` no longer walks every media file of the title once per episode: a 480-episode season drops **27.05 → 0.81 ms** (33×) and a typical 24-episode season 0.161 → 0.034 ms (4.7×), with identical rows and order.
- **Terminal notification updates are batched** — a 500-row outbox drain drops **30.17 → 1.56 ms** (~19×) by grouping terminal updates into one statement per error code instead of one per row, with byte-identical final rows; failed rows are now each logged and rescheduled with backoff.
- **Bulk download access shares one title rating verdict per series** — for a restricted profile, episodes of the same show no longer repeat the identical title-rating read: the route checker memoizes each title's verdict for the request (10-episode season: 20 → 11 statements, one identity read per file plus one shared rating read), while per-file identity/missing-file/plugin checks and per-item results are unchanged. The title detail read with `include=similar` shares its verdict with the similar query too (6 → 5 statements), and the query-count benchmark now covers a restricted profile and the season queue path.
- **A default playlist page drops redundant count and row reads** — when no `type` filter is sent the items page reuses the type-agnostic count aggregate instead of running the identical query twice (4 → 3 statements), and the default-list items path passes its already-ensured playlist row instead of reading it again (6 → 4 statements for the page with both changes); counts and filtered totals are unchanged.
- **A progress heartbeat invalidates every cached read that embeds watch state** — invalidation now also drops cached entries whose `include` asks for `state` or `progress` on any path (episodes, seasons, discover, metadata and media-file reads), so a heartbeat cannot leave stale watch state for up to a minute; the existing progress path prefixes stay.
- **A backup is verified once before restoring** — the restore fingerprint reuses the digest from the fresh inspection instead of hashing the file again.
- **Finding the backup to restore no longer reads every retained backup** first; only the selected backup is verified.
- **Catalog title search uses the trigram index** instead of scanning every row, so substring searches stay fast as the catalog grows.

- **Library statistics no longer stall the server while counting paths** — a multi-path library's per-path counts are now tallied in small time slices, so other requests keep answering while a cold aggregation runs; the totals are unchanged.
- **Cancelled subtitle extraction no longer reports an error** — when a client disconnects or the server shuts down mid-extraction, the track still fails as before but is logged as cancelled instead of as an extraction error.
- **Disconnected image requests no longer report an error** — an image request abandoned while waiting for an encode slot now settles as a cancellation instead of a service error; the disconnected client still gets the same answer.
- **Trickplay orphan scans read artifact records in pages** — the scan behind storage reports and orphan cleanup no longer loads every artifact row at once, so a large catalog cannot spike memory there; the reported orphans are unchanged.
- **Shared in-flight responses keep the leader's cache headers** — a request that joins an identical concurrent request now receives the same Cache-Control, ETag and Vary headers instead of a bare 200.
- **Cache keys no longer store raw credentials** — session cookie, Authorization and API key segments are kept only as SHA-256 hashes, so identical requests still share a key without the secrets lingering in cache keys.
- **An event emitted during a replay at the buffer cap is delivered once** – it could arrive twice while one snapshot frame was skipped; it now comes after the completion marker, as documented.
- **A repeated shutdown signal no longer hangs on a stuck log sink** – the flush before the forced exit is bounded by its budget (5 s in production): a never-settling sink now exits at the budget instead of waiting for the global deadline (~96 s), while a healthy sink still flushes first (measured: exit at 250 ms vs no exit within 2 s).
- **Image variants and artifact files no longer hang on a dead mount** — both serving probes are bounded by the storage-health deadline: a never-settling filesystem now answers absent at the deadline, while a degraded root reports `storage.unavailable`. Healthy-path cost is +0.6 µs per probe against encodes measured in tens of milliseconds.
- **Batch watch state answers up to 500 titles** — `GET /me/playback-suggestions` and the watch-status batch refuse a longer list with `validation.id_batch_too_large` instead of silently answering only the first 50.
- **Compat requests no longer count against the global rate limit twice** — the inner dispatch reuses the outer resolved session and skips the duplicate global consume, so legacy clients get the same budget and `X-RateLimit-*` headers as direct requests (composed routes 8 → 1 per request; the per-route limit still counts once). Compat credentialed requests also drop the redundant derive: **14.5 → 12.8–13.7 µs**.
- **Legacy clients no longer get a 500 from compat routes when answers are compressed** — inner dispatches whose answer is parsed no longer forward `Accept-Encoding`, so cached compressed responses are not fed to `response.json()`. Every affected reply and composed route returned `SyntaxError` 500 before and now returns the same 200 bytes as without the header; pass-through routes still negotiate compression.
- **Manifests and plugin settings survive a power loss** — `writeFileAtomic` gained an opt-in durable mode that fsyncs the file before the rename and the directory after (0 → 2 syncs, deterministic), used for plugin config/lockfile, library icons, adoption/download/backup manifests and the restore marker; ordinary cache writes keep the non-durable path unchanged.
- **Cancelling a plugin or update install now interrupts archive extraction** — the extract worker takes the install's abort signal, checks it between entries and is terminated on abort, while its deadline timer no longer keeps the process alive. Abort to settle: **~310 ms → 0.4 ms**, partial files removed; a completed extraction is byte-identical.
- **AC3 and EAC3 audio no longer break playback** — they are still copied untouched when the track starts at the beginning of the video, and re-encoded to AAC only when it starts later, which fMP4 cannot describe. TrueHD is always re-encoded to AAC. Video is always copied.
- **Playback decisions understand the codec names clients actually send** — aliases like `hev1`, `ec-3`, `ac-3` and `mp4a.40.2` now normalize to the same names as file codecs, so copy/transcode compares like with like. Copies into fMP4 are refused for video codecs the muxer cannot tag (VP8, Theora, WMV, MJPEG) and for AAC above 5.1 channels (browsers reject 7.1), the AAC encoder is clamped to 5.1, and copied ADTS AAC gets the `aac_adtstoasc` bitstream filter so the MP4 muxer accepts it.
- **Playback probes and on-demand images no longer queue behind bulk work** — the ffprobe and sharp semaphores have a priority lane for interactive callers while bulk keeps every slot when nothing interactive is queued, with an anti-starvation bound. Interactive wait: **793 → 190 ms** at cap 2 (−76%), **1,597 → 191 ms** at cap 1 (−88%); bulk throughput unchanged.
- **Local artwork is no longer copied before processing** — the image pipeline reads the user's file directly (and never deletes it), saving a full copy per artwork. 200 posters: the 116 MB file copy and its temp churn are gone, logical writes **−56%**, wall ~−3%, output bytes identical.
- **Log bundles cross into the worker without copying** — the log buffers are transferred instead of cloned, and the zip comes back the same way. A 64 MiB bundle: peak RSS **268 → 131 MiB** (−51%), elapsed **660 → 618 ms**, zip content identical.
- **Subprocess output is bounded even when a caller does not ask for a cap** — collected ffmpeg/probe output defaults to an explicit ceiling and exceeding it kills the process with `ffmpeg.output_limit_exceeded` instead of silently truncating, while unused stdout is discarded. A child flooding 67 MB: **67 MB retained and ~212 MiB peak RSS → rejected at 10 MiB, ~89 MiB peak** (back to baseline); under-cap output is byte-identical.
- **Static assets stop re-deriving constants for every file** — the web-dist root resolves once per configured value, the Accept-Encoding choice is memoized, and security headers are written directly into the response headers. Per asset: **~1,980 → ~1,440 ns** (−28%), a 30-asset page **~59 → ~43 µs**; 749 header/body rows byte-identical.
- **Host allow-list checks stop rebuilding URLs on every request** — the middleware reuses the revision-keyed normalized host set and parses the Host header in place. An enabled request with three entries: **390–700 → 70–90 ns** (−82…−87%), the disabled path **12.6 → 4.6 ns**; scheme-prefixed entries now match their host and userinfo/path tricks are rejected (fail-closed), with every other allow/deny decision identical.
- **Responses are no longer copied and negotiated twice before compression decides** — bodies stay strings until they actually compress, the size and type checks run before any byte copy, and the encoding is negotiated once from a single parse. A 225-byte JSON record: **433 → 322 ns** (−26%); an 8 KB body of an excluded type: **2,893 → 2,240 ns** (−23%); compressed output byte-identical across 19 encoding/body rows.
- **Cookie adaptation no longer rebuilds arrays per request** — the scheme adapter scans the cookie header once and detects the auth cookies in place. A four-cookie header: **~500 → ~225 ns** over HTTP and **~600 → ~217 ns** over HTTPS (−56%/−63%); a matching scheme stays at ~4 ns, and 60,000 fuzzed headers produce byte-identical output.
- **Requests stop paying for cookie parsing they do not use** — the auth middleware extracts only the profile cookies and session token it needs, from one header scan, and only after the public/API-key early-outs. Credentialed requests: derive **~2.0 → 0.7 µs**; `http` bench on health/ready **+5.8% / +7.0%** req/s at c=1/c=10, with identical cookie semantics over 5,000 fuzzed headers.
- **Scans stop re-resolving their roots for every file** — the scanner resolves confined roots once per scan and admits files in bounded batches, while every file is still re-checked so a symlink swapped in mid-scan is rejected. A 20,000-file scan: **555 → 62 ms** p50 (~9×), root realpath calls **20,000 → 1**.
- **Three per-request allocations in the HTTP layer are gone** — CORS reuses a pre-joined methods string, rate-limit headers are written directly, and API-path classification compares literals. Per call: methods join **59 → 0.6 ns**, rate-limit headers **43 → 4 ns**, path check **33–58 → 4–6 ns**, with identical outputs.
- **Bulk downloads release their sockets** — artwork and provider downloads share one bounded fetch session instead of the process-wide pool, so idle connections and TLS contexts expire after ~30 s instead of 300 s (20 idle sockets after a 20-host burst drop to 0 within ~40 s; connection reuse is unchanged). The session is closed at shutdown.
- **Recommendation scoring stops hashing strings per pair** — feature ids are interned to integers per census generation and the similarity/evidence kernels probe dense arrays, while the string maps stay canonical for every public shape. Warm recommendation build: **29.5 → 21 ms p50** (−28%), cold unchanged, and the full scored-output digest is bit-identical on the real catalog.
- **A saturated XML pool no longer parses large documents on the main thread** — above-threshold documents wait for pool capacity (bounded, abortable) instead of falling back inline. A burst of 24 2 MiB documents: longest event-loop delay **~1,900 → ~10 ms**, zero failures and byte-identical results; small documents still parse inline.
- **Plugin analyses share the heavy-subprocess budget** — their private four-wide semaphore now uses the same width as software transcodes. Under maximum contention a transcode is **20%** faster and trickplay **25%** faster, with peak concurrent ffmpeg processes down from 12 to 10; a batch of four analyses now runs two-wide.
- **Plugin sprite frames are extracted five at a time** — a multi-input single ffmpeg spawn with one thread per input replaces one spawn per frame. A 150-frame sprite: **14.7 → 6.5 s** (−55%), 30 seeks **−62%**, at the same spawn bound.
- **The memory freed by a census rebuild is returned to the OS** — a single deferred forced collection runs at refresh completion, off the request path. RSS right after the rebuild: **−47.6 MiB median** (probe), at a ~16 ms pause once per rebuild; peak is unchanged by design.
- **Sharp concurrency is capped by available RAM as well as CPU** — at 1–2 GiB one image encode runs at a time instead of two. Peak RSS during a saturated batch: **~201 → ~168 MiB** (−15% to −18%), while saturated throughput halves (single and interactive encodes unaffected); from 4 GiB the CPU budget decides as before.
- **Cache weights are computed without serializing the value** — a structural walker counts strings, numbers and slots directly instead of `JSON.stringify(...).length * 2`. Weighing a provider payload: **11.6 → 3.2 µs** (3.6×) and a discovery page **11.6 → 1.8 µs** (6.3×), weight within +1.2% and no payload-sized string allocated.
- **Background work yields by elapsed time, not item count** — a 2 ms time-sliced yielder replaces count-based sleeps in the scanner, census, discover scoring, facets, filter options, subtitle sweep and orphan purge, with the primitive chosen per cadence. HTTP p99 during census work **13.8 → 6.3 ms**, several sweeps **8–18% faster**, wall cost below 2% per site.
- **Trending keeps only the best entries while scoring** — the full sort before slicing is replaced by bounded insertion on both the main and fallback paths. Ranking 10,000 candidates into 24: **1,080 → 25 µs** (−98%); at the real pool sizes ~−30%.
- **Search relevance scores candidates without re-normalizing them** — the normalized haystack is cached (bounded), the empty needle returns before any work and the occurrence loop stops once no tier can improve. Scoring 1,000 candidates: **1.44 → 0.34 ms** (−77%), hit-heavy queries −84%; never-repeating titles pay +21% on the cold path, and 1.77M comparisons are bit-identical.
- **Fuzzy title matching tokenizes without allocating** — token ranges are scanned in place over the normalized string and fed to the existing banded kernel. Distance on prepared pairs: **372 → 145 ns** (−61%) and **368 → 169 ns** (−53%) for fixed queries; 45,728 compared pairs identical.
- **Title normalization takes an ASCII fast path** — pure-ASCII titles skip the unicode folding pipeline and the year is extracted arithmetically. All 5,102 real titles: **834 → 701 ns** (−16%); ASCII titles **590 → 267 ns** (−55%), clean ones −75%, year extraction **−60%**; non-ASCII titles pay +6.5% for the fallback scan, output identical on 15,501 compared values.
- **Client IP parsing allocates nothing on the rate-limit path** — forwarded-for hops are scanned in place, IPv4 octets are validated by code unit and the IPv6 /64 key is built without split/map arrays. Combined resolve+key: **−21% to −63%** (IPv6 key −48% to −83%), with 71k fuzz cases and a committed parity corpus showing identical output.
- **HLS playlists are parsed in one index scan** — line splitting, trimming, regex matches and a Map are gone, and the segment list is built in order with the same state machine. Parsing a 5,000-segment playlist: **1,006 → 372 µs** (−63%); 100 segments **27.5 → 12.7 µs** (−54%), output identical on a 14-case corpus plus fuzzing.
- **The diagnostics bundle no longer blocks the request thread** — the zip runs in the existing log-bundle worker instead of synchronously. A near-max 2 MiB bundle: max stall **27.4 → 2.3 ms**, unzipped content and zip length identical (total latency rises 28 → ~60 ms, accepted like the log bundle).
- **Web assets are served from Bun's static route fast path** — files in the web dist are enumerated at boot and served with baked headers (encoding variants, ETag, ranges, 304) before the Elysia middleware chain. Asset requests: **8.2k → 20.9k req/s at c=1**, **17.3k → 58.3k at c=10** (+155% to +242% across asset/304/Range); the SPA entry is unchanged.
- **Idle keep-alive sockets are reclaimed after 30 s instead of 255 s** — the global HTTP idle timeout is now 30 s and only the playlist handlers extend their own request to 255 s. 200 idle clients: **204 sockets held → 3** at 35 s, playlist waits of 35 s and 65 s still complete, nginx-proxied reuse verified; RSS unchanged.
- **The rating filter stops copying when a profile is unrestricted** — the identity function is returned instead of a filtered copy of six discover sections. Micro: **−91%** on a discover build, HTTP unchanged.
- **Allowed hosts and Accept-Encoding are normalized once** — the allowed-hostname set is memoized per settings revision and the encoding header goes through a bounded memo. Self-host origin check **3.39 → 0.39 µs** (−88%), encoding normalization **−91% to −96%**, results byte-identical.
- **A failing parallel batch stops starting new work** — `mapConcurrent` no longer launches the remaining iterations after the first rejection, while already running items settle in the background. 100 items with one early failure: **100 → 5 started**, drain **~502 → ~21 ms**, rejection value and timing unchanged.
- **The daily statistics pass stops sampling media files** — `media_files` is analyzed fully, so the library row estimates are no longer ~4.7× too low (1,001 → 4,763 average); 29 query shapes keep their plans, cost +12 ms per statement.
- **Synchronous compression limits scale with CPU speed** — on a slow core the sync ceilings shrink (floor 0.35×) so payloads that could block the loop move to the async path: 64–256 KiB bodies go from a 0.07–0.38 ms sync stall to none, req/s within noise (−2.2% worst); a fast host behaves byte-identically.
- **A transient watchdog failure no longer disables the systemd heartbeat** — it backs off and disables only after three consecutive failures, resetting on success.
- **A failed probe retries once with the full probe budget** — when ffmpeg dies before producing the playlist, the session restarts once with FULL analyzeduration/probesize before falling back to software decoding, as the documentation already claimed.
- **Plugin analyses can no longer oversubscribe the host** — the requested ffmpeg thread count is clamped to the server's thread budget (0/auto and non-numeric values pass through).
- **Trickplay pacing no longer idles a worker slot** — the cooldown is applied by postponing the next job instead of sleeping inside the concurrency-1 handler.
- **Worker names and descriptions stay live** — the normalized definition delegates to the source getters instead of freezing their values at registration.
- **Webhook deliveries no longer reuse a pooled socket that may already be closed** — one-shot POSTs open a fresh connection, so a peer's idle close cannot turn a delivery into an ECONNRESET that Bun never retries. Lab race: **5–13% failed POSTs → 0**, at one connection per delivery.
- **Followed redirects release their response bodies** — an abandoned hop is cancelled, so its socket returns to the pool instead of waiting for GC.
- **The smart-play watched flag is a number again** — the raw driver returned a bigint on drizzle rc.6.
- **The ffmpeg reap bound starts after SIGKILL** — a process exiting at ~12 s is no longer reported as a kill-timeout at 10 s or have its slot released early.
- **Media-file parsing reuses hoisted column keys** — the four static column key lists and the downloads page column selections are built once instead of per call. Parsing a media file: **~6.5–8%** faster (2.9 → 2.65 µs), output identical.
- **Realtime events stop building the legacy frame twice** — the replay budget is computed arithmetically from the compact payload and the legacy string is built lazily only when a legacy connection is present. Per event: **2 → 0 legacy builds** for a compact-only fan-out, **2 → 1** mixed, mean **−27% to −29%** (`--strict`: faster in all four scenarios), byte accounting and frames identical.
- **A disconnected playback client stops its wait immediately** — seeking no longer polls for up to 2 s after the client is gone (a disconnect after the third decision read now stops at 3 reads instead of 21), and a playlist waiter that loses its race settles on abort instead of parking until the ffmpeg process ends.
- **A failing background task no longer disappears silently** — update checks, notification channel dispatch and the worker watchdog now log and contain their errors instead of becoming unhandled rejections (which exit the process) or silent retries.
- **SFTP backup targets can no longer take the server down** — an early-exiting `sftp` client (bad host or key) settles the batch as unreachable instead of throwing an uncaught pipe error, transfers get a size-derived timeout instead of a fixed 30 s, retention hash-verifies the newest copy before pruning, and a retention run uses one SSH session instead of one per file.
- **Identical CJK or emoji titles no longer score as unrelated** — bigram codes overflowed 32-bit integers for characters at or above U+8000, so the hash could never match them. Identical Korean, emoji and mixed titles now score 1 instead of 0 / 0.69 / 0.5; ASCII scores are bit-identical.

### Fixes

- **A change shows up on the next read** — after a watchlist toggle, rating or edit, browsers and apps could keep showing the old answer for up to 5 minutes. Signed-in responses are now revalidated on every use (`private, no-cache`), and an unchanged one still costs only a 304.
- **Relocating a media file no longer serves stale subtitle paths** – subtitle info and extracted content are invalidated on the move, so playback and extraction use the new folder immediately instead of for up to 30 minutes.
- **Re-adopting a stored artifact no longer inflates the owner's storage total** – 200 retries leave the total at its true 10 bytes instead of 2,010, so storage-budget rejections stop firing falsely; an aborted recovery sweep now also drops cached byte totals.
- **Backup hashing no longer stalls the server** – hashing a large backup hands the event loop back by elapsed time while streaming, so requests keep answering; the digest and byte count are unchanged.
- **The daily statistics pass yields between connections** – each connection's ANALYZE now runs in its own tick, so a large catalog cannot stall requests for both walks at once; the statistics are unchanged.
- **Image requests can be tuned past the default limit** – the image-optimization budget now accepts an administrator override like other read-only routes, capped at ten times the default; the default is unchanged.
- **Playback, previews and subtitle extraction only open files inside active libraries** – a media path whose target changed to a link outside its library is refused instead of read, stored artifacts resolve their confined real paths, download and plugin blob paths stay inside their storage roots, and search requires an active profile on restricted accounts.
- **Uploads and local artwork are hardened** – subtitle uploads roll back the stored file and row when the manifest cannot be written, decode UTF-16 and sync the file before the manifest; local artwork must be a regular file; uploaded image temp files are removed when persisting fails; and deeply nested SVG library icons answer a validation error instead of a server error.
- **Configuration paths and library roots are constrained** – startup refuses to clean or create data directories that are a filesystem root or contain the data or install directory, unsafe `paths.*` writes and library roots overlapping the server data directory are rejected, and orphaned sidecar subtitles are cleaned up.

### Performance

- **A library with an empty path no longer rescans its files on every read** – a path owning no files never entered the path-stats cache, so its library rescanned all files on every enrichment; it is now cached at zero and warm enrichment on the largest multi-path library in the real catalog drops **3.2 → 0.03 ms**, with identical counts.
- **Trickplay jobs no longer load library statistics they discard** – resolving a file's storage mode loaded the library with its per-path file counts, rescanning a multi-path library's files whenever the cached counts had expired (and on every call for a library with an empty path); the counts are now skipped, so a cold start on the largest library in the real catalog drops **12.6 → 0.02 ms** (longest synchronous span **3.9 → 0.06 ms**), with identical storage decisions.
- **The recommendation census snapshot is parsed at startup instead of on the first Discover request** – the first request after a restart no longer waits on the snapshot parse; a missing or unusable snapshot still counts as a miss and startup continues.
- **URL parsing no longer shares cached mutable objects** – a warm hit costs ~60 ns more but distinct-URL churn is **−96 ns** faster, and a caller can no longer pollute another's parsed URL; 40 input classes unchanged.
- **Streaming durations are read from the row instead of a 30-minute cache** – a direct duration write is visible immediately (previously stale up to 30 minutes) and eight scattered invalidation sites disappear; the read costs one indexed lookup (18 µs, stated).
- **Plugin route bodies are read natively when the length is declared** – dispatch at 512 KB drops **141 → 83 µs** (−41%), 64 KB −38%, with byte-identical bodies and cap errors.
- **Binary routes read only the conditional header they need** – ~**210 ns** fewer per image/subtitle request (replica), ~100 ns for library icons, with byte-identical 304/200 decisions.
- **WebSocket handshakes parse cookies only when the unlock is needed** – **−2.6 µs** per handshake in the isolated measurement, with 18 identical lock/unlock outcomes.
- **Plugin route bodies are decoded with a compiled check when the schema allows it** – dispatch **1.52 → 0.52 µs** for small bodies (2.9×), 17.9 → 7.8 µs for 50 items, with identical values and errors across 30 cases.
- **Public GETs skip cookie-scheme adaptation** – **294 → 11 ns** per image request on HTTP (−96%), with identical responses and Set-Cookie rewriting.
- **Rate-limit-exempt requests skip client-IP stamping** – **−196 ns** for IPv6 peers on exempt paths (−45 ns IPv4), at a stated ~30–50 ns classifier cost elsewhere.
- **Keyword concentration orders entries by scatter instead of a second sort** – **12.2 → 8.5 ms** per 25k-keyword build (−29…−33%), byte-identical output.
- **The strongest profile features are selected without a full sort** – **0.456 → 0.039 ms** (12×) at full profile size, 3.6× at 1,000 features, with identical choices across 3,026 cases.
- **Watch analytics group by numeric tuples instead of collated strings** – **14.6 → 2.4 ms** (−84%) at 8,760 groups, −83% at 18,250, with identical buckets, sums and rounded minutes.
- **Episode ordering reads precomputed ranks instead of map lookups** – **−27…−31%** on the aligned manual branch (−10…11% shuffled), at a stated +1.5 µs on fully reversed manual lists, with byte-identical order across 463 cases.
- **Orphan sidecar lists reuse the detector's order by default** – the sort stage drops **0.375 → 0.041 ms** (−89%) for 10k records, with 37 identical orderings.
- **A new backup is hashed once instead of twice while it is created** – **−9.9%** per backup (526 → 474 ms on 202 MiB, more on cold SD), with the manifest checks unchanged; downloads and restores still verify the full hash.
- **Restoring a database swaps the staged file by rename instead of copying it** – the swap step drops **7.8 → 2.8 ms per 128 MiB** (≈41 ms/GiB warm, ≈214 ms/GiB without reflink), with identical outcomes and a `cp` fallback.
- **Update installs fetch the checksum listing while the archive downloads** – **−33%** of the component install in the simulated 200/100 ms case, with identical error precedence and cleanup.
- **Concurrent catalog reads share one manifest fetch** – 20 cold callers drop from 20 fetches to 1 (wall unchanged when fetches overlap), with identical data and retry after failure.
- **Merge and split previews look up files and episodes through maps** – **−50%** for a 750-item split preview and −26% for a merge, with byte-identical plans.
- **Compat GET rewrites no longer materialize the outer body** – **−173…−367 ns** per bodyless GET, and legacy image uploads now parse the form once (they previously failed with "Body already used" and never reached the inner route; 8 MiB uploads use one copy less).
- **Legacy admin refresh routes decide access from the resolved session** – **236 → 142 µs** per refresh call (−40%), with identical refusal envelopes.
- **Legacy raw uploads are streamed instead of buffered** – a 64 MiB upload peaks at **~38 MiB instead of ~350 MiB** and takes half the time (94–101 → 47–50 ms); an aborted upload now settles instead of hanging.
- **Watch analytics group plays by integer day/hour keys** – the per-play aggregation drops **8.5–9.4 → 2.3–2.6 ms** (−70…−74%) and distribution building −39…−47%, bit-identical across 215 corpora in two time zones.
- **Merge planning groups episodes once instead of rescanning per source** – the conflict check drops **4.76 → 1.50 ms** (−69%) and the full 20-source plan −43%, with a byte-identical plan.
- **Restore previews hash the backup once, and the confirmation reuses that digest** – a dry-run drops **236 → 115 ms** (one full hash of a 202 MiB backup) and a confirm 416 → 301 ms, with identical fingerprints and responses.
- **Image source versions are read fresh instead of cached** – an in-place rewrite is now detected immediately (previously invisible for 5 minutes); the warm descriptor path pays one bounded stat (+12.4 µs, stated), with pinned variant etags.
- **Compat preview bodies get `dryRun` inserted as text** – **−42%** at 34 KB (82 → 49 µs) and −11…−14% at 225 B, falling back to the old parse path whenever the shape is not provable, with 32 identical inner values.
- **New-content badges are hoisted per page and skipped where they would be stripped** – the by-ids card pipeline drops **80.6 → 37.8 µs** per 500-row page (−43 µs), list pages −5 µs, with identical badge output.
- **Playback progress skips the per-file DTO when the response does not include it** – dense 300-row aggregation **−36%** (0.206 → 0.132 ms), with byte-identical responses across 16 scenarios.
- **Downloads load display data and pins only when returned** – route list **−14%**, detail **−11%**, one statement and ~48 PK probes fewer per page, with 29 identical response scenarios.
- **Relation-field selection is memoized by field set, not array identity** – **−47…−71%** on derived field configs (wide shapes stay at parity), with byte-identical segments on 20,000 fuzz trials.
- **Discover top-10 strips unrequested ride-along fields instead of re-projecting** – **213 → 39 ns** per card (−81%), ~1.8 µs per request, with identical key order across 27 unit and 30 service scenarios.
- **Library list/detail load paths, stats and provider priorities only when returned** – cold list **−52%**, cold detail **−50%**, 2→1 and 3→1 statements, with 26 byte-identical responses.
- **Episode lists and details load media files only when the include or the action check needs them** – **−35%** at 24 episodes, **−62%** at 500, detail −37%, with 24 identical response scenarios.
- **Media-file lists load stream relations only when included** – default list **5 → 2 statements**, **−20%** at 24 files and **−53%** at 500, with 27 identical response scenarios.
- **Latest-backup metrics stat their files in bounded waves** – warm **3.5×** faster and latency-bound runs **~14×** (1686 → 120 ms), while a dead mount still fails in one wave with the same first error.
- **Trickplay sprites are written as they render** – **−13.5%** per build (28 ms) and peak temporary sprite disk **−86…−93%**, with identical manifests, VTT and failure behavior.
- **Trickplay adoption probes its artifacts in parallel** – **0.756 → 0.177 ms** per check (~4.3×) with identical results and in-order error precedence.
- **Boot skips the trickplay manifest upgrade when the catalog is unchanged** – later starts no longer load every trickplay artifact row and probe every generation's manifest file; a stored fingerprint (server version, manifest format and artifact counts) gates the upgrade, so new artifacts, a version change or a restored older database still run it. On the real catalog copy (5,345 core trickplay artifacts, 1,225 generations): **5,345 rows loaded → 1 aggregate row, 3.9 → 1.1 ms** median for the database segment.
- **The discover background build yields while preparing candidates** – the longest synchronous span drops **20.35 → 8.29 ms** (−59%) with an unchanged total and identical recommendations.
- **Episode lists load progress in one lean read instead of per title** – **21×** faster at 24 episodes (8.25 → 0.38 ms) and **30×** at 500 (41.4 → 1.36 ms), with identical states for ties, movies, wrong seasons and other profiles.
- **Census snapshot loading stops rebuilding every feature id** – **90.3 → 40.4 ms** per process load (−50 ms) with a flat heap footprint and byte-identical keys.
- **Census snapshot saves in yielded chunks** – the longest synchronous span drops from **17.5 ms to ~2.1 ms** (background total +3–5 ms, accepted), with byte-identical snapshot files.
- **The recommendation vector builder weights fresh features in place** – **−4.3…−9.2%** per build in paired rounds (audit class ≈2.9%), with 10,204 byte-identical vectors.
- **The Kodi sidecar writer fills crew in one pass** – **−22%** per document build (≈2.0 ms per 5,102-title rebuild), with 18 byte-identical documents including unicode and duplicate members.
- **Metadata state mapping fills its maps in one loop and chunking stops copying the list** – **−10.5…−12.4 µs** per 500-row page, −2.1 µs per 2,000-id chunk, with byte-identical pages.
- **Recommendation seeds, analytics and insights select their top K without sorting everything** – **−94%** for 5,000 seeds (324 µs), analytics top titles −95% (272 µs), ranked actors −93%, with identical order including ties.
- **Recommendation scoring avoids per-genre objects and tiny-array sorts** – the 500-candidate scoring pass is **−22.7%** (666 µs), seed similarity −23%, vector summary −80%, bit-identical on 29,098 golden outputs.
- **Credit sync resolves people in one pass** – **−24…−26%** of its JavaScript segment (≈39–41 ms per 5,102-title sweep), with byte-identical cast, crew and image output over 229 scenarios.
- **Library creation skips the hook remap when nothing changed** – **251.7 → 56.5 ns** per create (−78%), with identical rows, errors and duplicate-path handling.
- **Registration and login hooks build their inputs only when a handler exists** – **647 → 119 ns** per registration (−81%), with identical validation errors and handler-visible inputs.
- **Stream init skips track-map preparation without a handler** – **273.5 → 43.6 ns** per session create/switch (−84%), 103.9 → 40.1 ns for the bare hook, with identical selections and rejections.
- **Artifact creation skips the duplicate re-validation when the hook changed nothing** – **−41 ns** per write, down to the bare bus cost, with identical stored rows and rejections.
- **Metadata saves skip the plugin chain when no handler exists** – **274 → 18 ns** per title (≈1.3 ms per full-catalog sweep) while keeping the title/artwork validation, with byte-identical saved values.
- **The settings hook returns early when no handler exists or nothing changed** – **630 → 45 ns** per run at 12 keys (−93%), 2,178 → 49 ns at 50 (−98%).
- **The stale-artifact cleaner emits only when a plugin listens** – **87.1 → 0.57 µs** per 1,000 removed files (~150×), with deletions and subscribed events unchanged.
- **Ingest emits its discovered/identified events only when a plugin listens** – **75–82 ns per file** saved plus 40k fewer microtask yields per 20k-file scan, with identical payloads when subscribed and unchanged bookkeeping.
- **Playback progress and session lifecycle events are built only when someone listens** – the plugin segment drops **132 → 6 ns** per progress publish (−95%), session started/stopped −96%, with identical realtime frames and replay sequence.
- **Discover ranking skips the plugin staging when no handler exists** – **1,738 → 688 ns** per rank call (−60%), with identical results for duplicates, replacements and throwing handlers.
- **Bulk stream access skips the plugin policy loop when no policy exists** – **74.6 → 14.3 µs** for 500 ids and 97 → 22.5 ns per single check, with identical decisions and error shapes.
- **Seek, download-queue and profile hooks skip candidate work when no handler is registered** – **−42…−45%** per call, with 32 byte-identical behavior scenarios.
- **Genre and library facets skip the metadata join when unfiltered** – genre facets **6.8×** faster, library facets **8.1×**, with identical buckets and counts.
- **Stream facets count each title once per bucket** – subtitle-language **−19%**, audio-language **−22…−24%**, resolution −15…−16% on unfiltered facet reads, with identical buckets and counts.
- **The metadata list only loads the relations it returns** – default page relations **0.233 → 0.004 ms** at 24 rows and **3.171 → 0.054 ms** at 500 (5 → 2 statements), with 20 identical route scenarios.
- **The outdated-image probe stops at the first match** – with a fully outdated library the check drops from **3.72 ms to 0.0016 ms**, unchanged when nothing is outdated.
- **Legacy Page replies are spliced instead of re-parsed** – the `data` array is cut out of the JSON text: **−49%** at 24 rows, **−70%** at 500, with 3,308 fuzz cases byte-identical and a parse fallback for non-canonical input.
- **Legacy details-view reuses the resolved session instead of dispatching `/me`** – **6.39 → 0.099 µs** caller resolution (≈6.6 µs per signed-in request), with identical responses for anonymous, API-key, gated, PIN-locked and policy cases.
- **Compat identity queries are forwarded verbatim** – identity rewrites no longer re-encode the query string: **−53%** per legacy identity request (≈930 ns), with duplicate keys and encodings preserved as sent.
- **Details-view reuses its section set, reads the cookie lazily and no longer leaks report entries** – ≈140 ns per request, and the first-use report set stays bounded.
- **The host allow-list parses the host in one pass** – match **−21%**, no-match −27%, malformed ports −41% when allowed hosts are configured, with 30,116 identical decisions.
- **Compat path filling splits its template once** – **−53%** per moved request with one parameter, −47% with two, over 161 legacy routes, with identical encoded paths.
- **Origin decisions are memoized across requests** – same-URL warm checks **−52%**, distinct-query URLs **−70%**, no-Origin requests **−71%**, invalidated on any settings write with 154 identical verdict rows.
- **Compression decides synchronously when it does not compress** – small responses **−64…−204 ns**, returned `Response` bails −46…−307 ns, with a byte-identical 25-case header/body matrix; deduplicated followers now clone the shared response before the leader is finalized.
- **Client IP resolution skips impossible work** – rate-limit keys avoid an IP parse for dotted addresses (**−19 ns**, dotted hostnames −55 ns) and the forwarded-for header is only read when a trusted proxy is configured (**−15…−18 ns**), with identical results for 83 inputs.
- **Deduplicated requests skip a promise wrapper** – **25–60 ns** per deduplicated miss in fine-grained runs (coarse runs flat, within noise), with byte-identical shared responses and error propagation.
- **OpenAPI hooks run synchronously for ordinary requests** – **−40 ns** per non-spec request sequentially, **−50…−107 ns** paired, with identical spec, gzip, 304 and HEAD responses.
- **Push preload reuses the rows it loaded** – **−19…−27 ns** for one device and **−88…−108 ns** for ten, with identical messages, updates and logs.
- **Push error tickets are written in three statements instead of hundreds** – 100 invalid tickets **12.5 → 1.1 ms** (11×), mixed batches 7.4×, with identical device rows and warnings.
- **Webhook dispatch reads the clock once** – the timestamp header and `sentAt` can no longer disagree by a millisecond; the dispatch-level delta is below this host's noise (stated), the changed segment is ~4 ns faster.
- **The notification channel list is snapshotted per registration generation** – dispatch **−7…−8.5%** with 1–4 channels, with identical deliveries and mid-dispatch behavior.
- **Library-change notifications feed the coalescer lazily** – fresh 20k-path scans **444 → 86 µs** (−81%), identical-repeat scans −77%, with identical coalesced output.
- **A quiet-hours flush resolves muted types once**: **0.725 → ~0.23 ms** per 1,000 queued items (−66%), with identical delivered and skipped sets.
- **Notification creation skips the hook bus when no plugin subscribes** – **129.5 → 72.0 ns** per call (−45%), with identical normalized candidates.
- **A notification with nothing configured dispatches nothing**: the emit sequence drops from **~190–226 ns to ~11–15 ns** (~15×) by gating each transport before building its arguments.
- **The delivery decision is computed once per fan-out, not per recipient** – the 500-recipient decision loop **103.4 → 6.9 µs** (−93%), with identical decisions.
- **Push notifications are sent in batches across a fanout** – 500 recipients go from 500 Expo requests to 5 (stubbed wall −12% median), with identical messages, device updates and warnings.
- **An unchanged metadata refresh skips its write transaction** – **12.5 → 0.3 µs** per refresh (−97%), and a concurrent admin edit is no longer overwritten.
- **Person images enqueue in one batch when a title is created** – **4.93 → 0.59 ms** per 25 persons (−88%), with identical job rows under an operation.
- **Derived columns are refreshed only when their sources changed** – unchanged refresh **−16%**, crew-only −7.7 µs, two statements fewer, with identical stored rows.
- **Season sync loads only the episodes it can process** – the biggest show **816 → 601 µs** (−26%, −91% with a single-season payload), with identical synced rows.
- **Season and episode image jobs enqueue in one batch** – **8.5 → 0.62 ms** per 47 tasks (−93%), with identical job rows and totals.
- **Credit sync resolves each person once and compares rows without stringifying** – compute **170.7 → 109.0 µs** per 140 credits (−36%), equality **−63%**, with byte-identical rows.
- **A popularity-only person update no longer rewrites the name or the FTS index** – WAL **1,231,912 → 622,152 bytes** per 140-row statement (−49.5%), with byte-identical rows and search content.
- **An oversized body is served without being encoded for a cache that refuses it** – **80.9 → 39.7 µs** per 600 KB miss (−51%), unicode −46%, with identical responses.
- **A compressible ETag miss encodes its body once** – paired saving **3–4.4 µs** at 10 KB and **8.5–11.4 µs** at 200 KB (gzip), with identical ETags and bytes.
- **Cached JSON responses reuse their Headers** – cache hit **721 → 281 ns** (−61%), 304 revalidation **585 → 215 ns** (−63%), with identical headers in identical order.
- **Binary routes stop running a cache lookup that can never hit** – subtitles **−0.4 µs** per request, images within drift, dedupe and Vary unchanged.
- **The compat layer marks deprecation on the response it already has** – **670 → 70 ns** per legacy answer (~91%), with byte-identical responses.
- **Header records are converted in one pass** – **700 → 484 ns** per conversion (−32%), binary serving −15…22%, with identical emitted headers.
- **Keyset pages hydrate only their page, not the lookahead row** – loader-level **−2.8…−7.5%** (page-level within noise, stated), with byte-identical pages and cursors.
- **Discover top-10 cards load only the relations they return** – narrow fields **−42%**, the route's default **−38%** per build, with identical payloads.
- **Catalog lists merge their includes without an async hop per row** – people-style assembly **286 → 55 ns** per row (−81%), **143 → 28 µs** per 500-row page, with identical bodies.
- **Collection detail reads only what it serves** – **18.5 → 7.8 µs** without images (−58%), **59.5 → 28.7 µs** with them (−52%), byte-identical responses.
- **Narrow-fields pages skip building relations they exclude** – **16–26 ns** saved per row at each site (~8–13 µs per 500-row page), with byte-identical responses.
- **Explicit projections build their keys and column sets once** – key build **526 → 12 ns**, per-relation column selection **415 → 20 ns**, image-type parsing −42…44%, with identical rows.
- **An offset page builds its field mask once** – projection **520 → 319 ns** per card row (−39%), narrow −51%, `includesField` −84%, with identical rows and cursor behavior.
- **Cards are projected once, not twice** – the redundant second pass drops from **515 → 129 ns** per row (−75%), with identical key order and bytes.
- **Watched history loads only the relations it includes** – default page **0.26 → 0.085 ms** (−68%), all includes still −24…32%, with byte-identical responses.
- **People pages load images only when asked** – list default **−17.6%**, detail default **−21.4%**, with byte-identical responses.
- **The playlist cushion is detected on a 50 ms tick instead of 250 ms** – **143.6 → 30.4 ms** mean detection (−113 ms), at ~+2.8 ms CPU per worst-case cushion.
- **A seek waits on a 25 ms grid instead of 100 ms** – **−37.5 ms** on average when the process becomes ready mid-window, with identical decisions and errors.
- **The facet cache is weighed and RAM-scaled** – keyword-heavy fills drop from **303.8 → 49.9 MiB** retained (−84%), with identical facet values.
- **The log-tail cache keeps only the raw lines** – **6.74 → 2.53 MiB** retained per window (−62%) and a weighed budget, at ~+1–2.5 ms per admin query.
- **Keyword concentration is a compact array view** – **190.9 → 90.4 B** per entry (~2.97 MB at 30k keywords) with an identical snapshot format.
- **The playlist cache is weighed and RAM-scaled** – heap at its cap **117.2 → 30.4 MiB** (−74%) with accounting within 4% of real size.
- **Cached response bodies are weighed with their per-entry overhead** – tiny-entry heap at a 1 MiB cap **3.95 → 1.34 MB** (−66%), with identical bodies and eviction order.
- **Five name and title caches scale their caps with RAM** – **−5.47 MiB** heap at 1 GiB (15.39 → 9.92 MiB), with identical values and the 2 GiB behavior unchanged.
- **Three listing caches scale their budget with RAM** – 4 MiB at 1 GiB instead of 8: **~11.8 MiB** of real heap saved when full, with byte-identical behavior on large hosts.
- **Discover vectors are weighed at their real size** – the cache now holds **7.7 MiB** of real heap where it held 16.9 MiB at the same budget, with identical recommendations.
- **The SQLite page cache is released after a scan** – `shrink_memory` on both connections at the end of `optimize()`: **−19.2 MiB** RSS for 0.13 ms, with unchanged query results and warm re-scan time.
- **XML parse workers stop after two idle minutes** – **~37 MiB** released after a parse burst (RSS ~118 → ~81 MiB), at the cost of one ~31 ms respawn on the next large NFO.
- **Plugin integrity checks walk each package once** – the symlink check and the content hash share one traversal: **−7.4%** per verify (9.05 → 8.41 ms), with identical hashes and rejection codes.
- **Replay recording skips dead buffer slots instead of shifting the array** – **206.8 → 165.4 ns** per event at the 500-entry cap (−20%), with a bounded array and identical replay frames elsewhere.
- **The resync queue weighs events from their stored byte lengths** – per queued 4 KiB message **−88%** (32 KiB −98%), an 89% cheaper flush, with identical overflow points.
- **Independent shutdown steps stop together** – four hung timer-only stops **2,408 → 601 ms** at 600 ms budgets (12 s → 3 s at production budgets); the normal path is unchanged and every log line still appears.
- **Boot reads each plugin manifest once and probes stats once** – manifests **18 → 9 reads** (−58%), one stats select per table instead of two, and the loader reuses its lockfile cache, with an identical boot outcome.
- **A plugin blob read no longer waits behind a running write** – get during a 100 ms put **100.9 ms → ~85 µs** (~1,100×), plain hits unchanged, expired-file cleanup still locked.
- **Episode state reads only that episode's progress** – **0.83 → 0.091 ms** at 300 episodes (~9×; route ~4×), with 22 parity scenarios byte-identical.
- **The ffmpeg capability probe overlaps database preparation** – time to listen **752.5 → 729 ms** (−3.1% median on a warm DB; the window grows with the database work, up to the ~120 ms probe on an upgrade boot), with identical capabilities and failure ordering.
- **A plugin blob put reuses the entry row it already read** – **−17…−21 µs** per put (~8–10%), with identical stored rows and quota decisions.
- **A playlist page reads only the visible page** – **−52%** for a restricted profile at 500 items and **−82%** unrestricted, with identical totals, hidden counts and items.
- **Detail fragments probe one row past the page instead of counting** – seasons **−30%** (−14…−16 µs cold), media files −12…−16 µs, with identical pages and hasMore.
- **Library health reads only the requested library** – **2.59 → 0.39 ms** per detail request (~6.8×; 401 → 3 path stats), with identical payloads and 404 precedence.
- **Download file and retry read their owned job once** – retry **−13%**, a 50-job bulk retry **−39%** (−6.8 µs per job), with identical responses.
- **A metadata page reads its action counts in one grouped query** – **−17%** at 24 rows and **−32%** at 100 rows, with identical responses.
- **Subtitle content reads its row once on a cold request** – **61.7 → 46.0 µs** (−25%), with the access check still answering before the content error.
- **Bulk watch-state updates check access in one pass** – **~10 → 0.8 ms** per 500 ids for a restricted profile (~12×), with identical first-failure errors.
- **A media-files page loads its fragments in one query each** – state, artifacts and chapters batched per page: **6.9 → 0.83 ms** for 24 rows (~8×) and **133 → 9.9 ms** for 500 rows (~14×), 121 → 9 statements, with identical responses.
- **A profile with preferences is read once** – **69.3 → 59.5 µs** per detail request (−14%), with identical responses and not-found codes.
- **Storage-quota and artifact byte totals peek their cache first** – hit path **−26%** and **−41%**, with the loader still invoked once per miss.
- **Playback authorization skips the timer race when no plugin replaced the default** – **908 → 543–552 ns** per check (−39%), with identical decisions and errors.
- **The operations bus reuses its frozen input between phases** – before+after echo **620 → 404–433 µs** (−30…−35%) per 500-item rank, only when the before chain changed nothing.
- **The plugin access bus checks policies inline** – **−34%** for one policy and **−61%** for three, with identical allow/deny decisions and fail-closed behavior.
- **Plugin HTTP host checks parse their lists once** – declared hosts **−86%**, the settings allowlist **−73%** per check, with identical allow/deny decisions.
- **Plugin route validation uses compiled checks** – dispatch **283 → 115–130 ns** (−55%), with an interpreted fallback for schema kinds whose decisions could differ.
- **Plugin storage measures UTF-8 bytes without encoding a copy** – serialization **−27…−36%**, a checked update at the 64 KiB cap **−47%**, with identical stored values and quota errors.
- **Recognition skips the plugin-hook round trip when no plugin subscribes** – **924 → 732 ns** per file (−21%) on the default server, with identical identities.
- **Realtime registry lookups stop building intermediate sets** – session lookups **−42…−69%**, the per-user cap check **260 → 11 ns** (−96%), with identical recipients and order.
- **Hardware-acceleration verification stops at the first working encoder** – boot spawns halved when a preferred encoder passes (99 → 51 ms at width 2), a hung lower-preference driver no longer delays boot (605 → 51 ms), and GPU-less hosts keep their parallel width.
- **Resync starts at the first missing event** – a brief disconnect near the head **1,302 → 407 ns** (−69%), with identical replayed frames.
- **Packet probes stat their file once** – the caller's signature is reused: keyframe probes **−7…−8 µs**, 3-stream audio offsets **−9…−13 µs**, with identical results and cache keys.
- **Admin and global realtime fanouts stop copying their connection lists** – admin event at 1,000 connections **17.2 → 0.39 µs** (−98%), global broadcast −72…−77%, with identical frames.
- **Transcode progress parses each stats line once** – the gate returns the parsed values the callback consumes: **213 → 70 ns** per due line (−67%), with identical writes.
- **Trickplay stops decoding duplicate frames to pad its last sprite** – the last frame is copied into the empty slots: a 30-frame clip drops from 12 spawns to 8 (635 → 476 ms), 60 frames from 18 to 15, with byte-identical sprites and cues.
- **Keyframe lookups probe once per minute instead of once per 8 seconds** – a 10-minute scrub drops from 60 ffprobe spawns to 10, with unchanged cache memory at its bound and identical picks (exact keyframes at window edges are now found too).
- **FFmpeg output parsing skips lines nobody listens to** – info lines **88 → 3.6 ns** (−96%), the stderr tail **−25%**, with identical parsed events.
- **An admin media scan probes and decodes at the same time** – **161 → 80.6 ms** per file with equal probe/decode costs (−50%), identical findings and error handling.
- **One clock read per realtime fan-out** – 1,000 sockets **−22 µs** per event and **−10…−14 µs** per 500-frame resync, with identical frames and sweep decisions.
- **Realtime serialization reuses its last timestamp and type conversion** – same-millisecond bursts **450 → 287 ns** per event (−36%), legacy frames −35%, with byte-identical frames.
- **Plugin-UI assets are statted once from the loaded directory** – **−21%** per request (handle+body), −28% on the handler alone, with headers byte-identical outside the documented lockfile-edit window.
- **A large sidecar no longer delays the probe** – the probe starts in parallel with the sidecar read: **40.3 → 30.2 ms** per file with an 840 KB NFO and a 30 ms probe, with identical outcomes.
- **Discovery skips four repeated steps** – canonical entries reused, the confinement root prepared once, one glob scan, and provider tags read only from bracketed parts: **8.3–8.8 → 5.0–5.5 ms** per 20,000 files (−38%), with identical results.
- **The legacy details view computes actions once** – no second dispatch: **0.72 → 0.40 ms** per miss (−42%) and **0.31 → 0.064 ms** per cached hit (−79%), with byte-identical bodies.
- **Unread notification pages reuse the unread count** – the page total comes from the existing count cache when the filter matches: **6.72 ms → 66 µs** at 100k notifications (171 → 85 µs at 1k), with exact counts everywhere else.
- **Sidecar sync reads only the columns it uses** – media read **−62%** and library read **−40%** (2.37 → 0.04 ms on the catalog copy), with byte-identical sidecar trees and database rows.
- **Sidecar negotiation stats accepted encodings in parallel** – first wildcard hit with only gzip **44.1 → 33.6 µs** (−24%) or no sidecar **40.4 → 31.9 µs** (−21%), with identical responses and error masking.
- **The OpenAPI document is generated at startup instead of on the first request** – first fetch **51.3 → 9.7 ms** (−81%), at the cost of ~41 ms of boot; a failed prime falls back to the lazy path.
- **A scan pages the database while it is still walking the disk** – **69.1 → 66.5 ms** per no-change whole-library scan (pooled −3.0 ms; up to ~10 ms on a real catalog), with identical results and error precedence.
- **Freshly ingested files skip impossible chapter and marker deletes** – **22.6 → 0.4 µs** per file with no chapters (−98%), −21% with an intro marker, with identical stored rows.
- **Technical refresh reads only the fields its unchanged check needs** – **22.5 → 13.4 µs** per file (−40%), with the full row fetched only after a changed probe.
- **NFO lookup shares the directory listing cache** – one listing instead of two: **32.5 → 19.3 µs** per directory (−41%) in the locate+subtitles pipeline, and a dead mount now fails within its deadline instead of holding an ingest slot.
- **Analysis jobs skip the media read when no analyzer is registered** – **16.4 → 0.2 µs** per job (≥80×) and one query less per ingested file on a plugin-less server.
- **Ingest resolves library policy paths once per entry set** – **65.8 → 18.4 µs** per file at 99 entries (−71%), and one policy load per scan instead of two per root, with identical decisions.
- **Single-root scans read only their root's rows** – a file-path range instead of paging the whole library: a 962-file path scan **7.0 → 0.68 ms** (~10×) on a 12,606-file library, with identical added/removed/changed sets.
- **Static assets reuse their response headers** – **1,246 → 565 ns** per asset (−55%), 304 revalidations **854 → 320 ns** (−63%), with byte-identical headers and bodies.
- **The OpenAPI document is cached for clients that accept compression** – warm fetches **5–8 ms → 0.03–0.06 ms** for every encoding, with ETag, Cache-Control and 304 restored and byte-identical bodies.
- **TV scans parse an episode range only for names that can carry one** – **11.2 → 1.5 ms** over 12,606 existing files (−87%), with identical range files.
- **Universal search stops scanning past the named-branch cache cap** – a `LIMIT cap+1` probe: keyword-only cold search **3.81 → 2.59 ms** (−32%), titles+names −27%, company-only −21% on the catalog copy, with identical results and totals.
- **Host memory snapshots stop re-reading what cannot change** – **9.9 → 7.25 µs** per snapshot (−26%) when ZFS ARC stats are absent and the cgroup is unlimited, with identical readings.
- **An uncontended keyed lock allocates only its own gate** – **~325 → ~130 ns** per acquire (−61%), FIFO order and release-on-throw unchanged.
- **A manual collection order updates in 100-row CASE statements** – 500 rows **−43.5%**, 2,000 rows **44.9 → 5.0 ms** (−88.8%), with identical orders and transaction behavior.
- **Forwarded-proto resolution reads the last hop without splitting the header** – **20.5 → ~13.5–14.5 ns** per call (−28…−34%) in proxied setups, with identical results on 300k fuzzed headers.
- **Response-body invalidation walks the cache without collecting its keys** – prefix matching on the key itself: no-match flush **−18…−38%**, all-match **−17…−39%** at 500–8,192 entries, with identical remaining entries and order.
- **Image stable keys encode their constant component once** – **444 → 298 ns** per key (−33%; short keys −36%), byte-identical keys.
- **Dotted request paths skip the dot-segment rebuild** – a path can only contain a dot segment (or an encoded dot) when it has `%` or `/.`: dotted paths **195–290 → 21–25 ns** (−88…−91%), dot-free paths unchanged.
- **A first write no longer encodes its payload twice** – the buffer conversion happens only when an existing file must be compared: 100 KB first write **58.7 → 49.8 µs** (−15%), unchanged writes flat.
- **A series progress transfer updates rows in 100-row CASE statements** – 2,000 rows **707 → 16.3 ms** for progress (−97.7%) and **332 → 11.3 ms** for history (−96.6%), 500 rows −55%, with identical rows and errors.
- **Path normalization checks for a rewrite with native scans** – clean paths **74 → 34.3 ns** per call (−54%, ~0.8 ms per 20k-file scan), with identical results on fuzzed inputs.
- **An atomic write or download no longer unlinks a temp file it already renamed away** – `writeFileAtomic` **30.3 → 19.0 µs** (−37%), download finalize **34.7 → 22.2 µs** (−36%); failure paths still clean up.
- **A cache lookup reads the clock only for entries that can expire** – never-expiring entries go from **37.8 → 21.1 ns** per get/peek (−44%).
- **A rematch downloads artwork and syncs seasons side by side** – **183 → 92.4 ms** median with a 90 ms overlap; failures keep the documented allSettled form (single error rethrown, both aggregated).
- **A playlist reorder updates positions in 100-row statements** – 500 rows **−39/40%**, 2,000 rows **−80/81%** (17.3 → 3.4 ms), with identical positions and duplicate handling.
- **A write claims the queue lock synchronously when it is free** – **−0.13…−0.19 µs** per statement (~45% of the proxy overhead; ~26–38 ms per 200k-write scan here, ~3× on Pi-class CPU), with FIFO order and async context preserved.
- **An offset page without an id field no longer re-runs its query for the cursor** – the id is selected internally and stripped from the rows: **352 → ~200 µs** at offset 10,000 (−43%), one statement instead of two, with identical pages and cursors.
- **A refresh enqueues its person-image jobs as one batch** – instead of up to 25 single enqueues: **2.85 → 0.35 ms** (−88%), **75 → 3** statements, with identical job rows.
- **The mmap window is refreshed after a scan's optimize()** – it now covers the grown database file without a restart (64 MiB floor → 92 MB after an 80 MiB growth), for ~3.5 µs per optimize.
- **A multi-row CASE update runs in 100-row statements** – SQLite evaluates the CASE chain per row, so a 2,000-row call drops from **19.8 to 5.5 ms** (−72%; 500 rows −36%), with identical stored rows, duplicates and transaction behavior.
- **The SQL statement cache holds 512 statements on every host** – low-RAM servers no longer recompile after 128 distinct statements: with 300 distinct texts **8.54 → 6.61 µs** per point query (−23%) and **10.03 → 6.73 µs** per join (−33%); RSS is unchanged (44.6–45.4 MiB across caps).
- **The sidecar id probe is one projected query** – instead of a full-row COUNT/GROUP BY join per namespace: **152.5 → 15.6 µs** for a one-namespace hit (10.3×), **231 → 24.6 µs** for three namespaces (9.6×), with identical matches and priority.
- **A metadata refresh reads only the media-file paths it needs and resolves the library language once** – min-path lookup **253.5 → 58 µs** (4.4×), first-path **253.7 → 9.9 µs** (25×), instead of loading every full row per provider fetch and season sync.
- **A sidecar tv import returns a stored episode without refetching its season or re-queueing artwork** – **234.5 → 97 µs** per call (−59%); a special with the same number still follows the old full path.
- **Recognition reuses the library policy entries a scan already loaded** – **25.4 → 0.57 µs** per file (~45×) instead of re-querying every active library path; the unthreaded callers keep the query fallback.
- **The claim pass counts running jobs in its candidate query** – one statement fewer per pass (**6 → 5**), realistic-shape pass **~350 → ~325 µs** (~4%).
- **A push fan-out loads its device targets in one query** – instead of one per recipient: 20 recipients **20 → 1** SELECTs, wall **727 → 538 µs** (−26%); profile and account targeting are unchanged.
- **Enqueueing a worker job no longer re-validates the operation it just created** – **4 → 3** statements per single enqueue; caller-supplied operation ids keep the full existence and cancellation checks.
- **Download workers and deduped enqueues reuse their lazily loaded modules** – **~1.2–2.5 µs → ~25–40 ns** per later call (−98%), one evaluation preserved.
- **Cancelling a worker job reads its row once** – pending **4 → 3** statements, running **3 → 2**, terminal **2 → 1** (~20 µs per cancel), with identical outcomes including concurrent double-cancel.
- **The scheduler minute tick reads only worker deadlines** – three columns instead of full rows including parsed trigger JSON: **~32.2 → ~11.6 µs** per tick (−64%), with identical due sets.
- **A category manual run enqueues its workers side by side** – median **3.27 → 2.42 ms** at 16 workers (−26%), with the same started/skipped lists in member order.
- **A library scan no longer rewrites checkpoint cursors that nothing reads** – **88 → 47** statements per 20k-file scan (−41 UPDATEs), median enqueue time 4.62 → 3.45 ms; interruption detection and resumability are unchanged.
- **Backup staleness checks stop rescanning the backups directory after a failed run** – the discovered anchor is reused until a new run: **~56 → ~0.4 µs** per minute tick (~140×), with identical stale verdicts and alerts.
- **The Cookie header is scanned once per request** – the scheme middleware passes its pieces to the auth derive: mismatch **~678 → ~415 ns**, match **~335 → ~192 ns** (mostly a shared session-decode fast path), with identical extracted cookies.
- **A library scan normalizes its blocked paths once per pass** – instead of per file, and filters the discovered list only once: **2.6 → 1.53 ms** per 20k-path pass with one blocked path (18 → 3.3 ms with ten, 77.7 → 9.2 ms with fifty), with identical results including `..` entries.
- **2FA, backup-code count and logout reads reuse the 5 s session cache** – primed 2FA resolve **~280 µs → 0.9 µs**, backup-code count **~315 → ~44 µs**, logout one statement fewer, with expiry still re-checked on every hit.
- **Warm session, profile-lock and profile cache hits skip the promise path** – session **50 → 39 ns** (−22%), lock **93.5 → 37 ns** (−60%), profile **120 → 40 ns** (−67%), negative hits included.
- **Login skips the user lookup when no plugin hook is registered** – one statement fewer per password sign-in and 2FA verify (**1 → 0**), quick-connect redeem **2 → 1**, with identical hook candidates.
- **Resolved profile policies are reused until their row or the rule registry changes** – unrestricted **132 → 8.6 ns**, restricted **229 → 9.6 ns** per resolution, with identical policies.
- **Revoking the other sessions of a user is one statement** – the delete returns the ended ids instead of selecting them first: **3 → 2** statements per call, ~69 → ~60–63 µs, with the same rows, sockets and events.
- **Better Auth reuses its trusted origin list per settings revision** – instead of rebuilding it on every call: **~2,050 → ~2 ns** per call with trust off and **~320 → ~2 ns** with trust on, with identical lists.
- **The rate limiter updates buckets without relinking its LRU and memoizes IPv6 keys** – consume at 100 buckets **137 → 11.8 ns** (−91%), IPv6 key derivation **198 → 6.3 ns** (−97%), with identical allow/deny results and eviction choices.
- **PIN-unlock token verification is memoized** – a verified token is keyed by the token and a tag of the secret, expiring with the token: **945 → 117 ns** per locked-profile check (−87.5%), with rotated secrets and PIN changes still re-locking.
- **The notification channel limiter prunes its timestamps in place** – no filtered array per decision: **272.8 → 75.6 ns** per decision (−72%), with identical allow/deny verdicts and retained stamps.
- **The digest flush summarizes buffered items directly** – no temporary objects per item: **13,325 → 5,139 ns** per 1,000-item flush (−61%), with byte-identical digest payloads.
- **Notification inserts return only the id** – callers never used the other columns: a 500-row fan-out insert drops from ~3.6 to ~2.7 µs per row (−25–28%, ~0.5 ms per fan-out); stored rows are unchanged.
- **Webhook dispatch reuses its routing config and decrypts the secret once per settings revision** – routed event **2,858 → 1,111 ns** (−61%), unrouted **437 → 60 ns** (−86%); routing decisions and signatures are byte-identical, including after a secret change.
- **Muted notification types come from the cached preference rows alone** – instead of rebuilding every preference field: **~1,088 → ~253 ns** per resolution (4.3×), and the per-item cost of a 1,000-item quiet-hours flush drops from ~1.1 ms to ~0.25–0.34 ms.
- **New-episode fanout loads mute preferences in one query** – instead of one per recipient: cold fanout statements **51 → 2** at 50 recipients (**502 → 2** at 501), wall **−52%** at R=50; 8 golden scenarios identical (a warm 5-recipient call is ~17% slower, reported).
- **Push delivery clears device failures in one statement per batch** – instead of one UPDATE per device: 100 devices **101 → 2** statements (**754–794 → 84–163 µs**), 3 devices 4 → 2; error-ticket handling stays per device and 9 golden rows are identical.
- **Serving subtitle content no longer re-reads the subtitle row** – the access check takes the media-file id from the info cache (falling back to the unchanged DB read on a miss): cache-hit route **~103 → ~22 µs**, one statement fewer, with 404-before-403 ordering and post-delete 404s preserved.
- **A 200-id subtitle bulk delete flushes the response cache once and unlinks in parallel** – **44.6 → 39.2 ms** (−12%, −14.6% in the interleaved block), with identical deleted rows, files and per-id codes.
- **Subtitle upload inspection runs in bounded parallel instead of one by one** – manifest scanning is three concurrent phases and per-entry inspection keeps its error isolation: scan **4.6× faster**, full inspection **133.9 → 74.3 ms** (−45%) for 1,000 uploads; 8 golden scenarios byte-identical.
- **Editing a subtitle's label or language no longer throws away its extracted cues** – artifacts are dropped only when the content key changes: the next serve after a label edit is a cache hit, **~30.6 → 0.4–0.8 ms**; 11 golden rows identical, bitmap formats still refuse to serve.
- **The subtitle pre-extraction pass resolves each file's locations once** – one path-key hash and directory pair per distinct media file, the sidecar probe reuses the known location and is bounded, and the artifact scan stops at the byte budget: pass **10,787 → 4,056 µs** (−62%), budgeted scan **43,285 → 8,721 µs** (−80%); 13 golden rows identical.
- **Artwork export looks up poster and backdrop in one prepared query** – instead of two identical joins per title save: **22.6 → 10.6 µs per title** (−53%). The smallest-image-id-per-type rule is preserved exactly; 8 golden rows identical.
- **A subtitle extraction batch asks the database once, not once per track** – storage mode, adoption context and cache paths are resolved once per file and threaded through the batch, with output stats run in parallel: 8-track batch statements **17 → 1**, cache-hit serving **52 → 24.5 µs per track** (−53%); 15 golden scenarios deep-identical.
- **NFO lookup stops re-reading library policy for every file** – the scanner and ingest worker pass the already-loaded path-policy entries down, and candidate names resolve against one directory listing: movie-with-NFO **63 → 5.0 µs (−92%)**, TV episode **65 → 6.7 µs (−90%)**. Real ingest now pays zero policy queries per file; 17 golden rows identical.
- **The people search index stops storing a second copy of every name** — `people_fts` is now an external-content table over `people` with canonical maintenance triggers, and boot repair converts a legacy index and rebuilds it idempotently: **−14.1 MiB** (−71% of the index), rebuild **~3.8× faster**, person writes **−13…−28%**; 278-query search parity is bit-exact (bm25 included) before and after mutation cycles, and an orphaned index is rebuilt before it can be queried.
- **A library scan frees each root's results before walking the next root** — roots are deduped and consumed as they complete instead of all arrays being retained until the end. Peak transient retention on 200k files: **200,000 → 60,000 entries**, peak RSS median **−18.6 MiB (−15%)**; admitted files and per-file stats are identical, and the only order change is proven unobservable for outcomes.
- **Keyset pages hydrate only the rows they return** — the lookahead row still decides `hasMore` and the next cursor but is no longer hydrated; page contents and every cursor string are identical.
- **Explicit-field detail reads stringify their id list once** — the relation plan and column signature are memoized per fields selection and the id JSON is built once instead of per relation; the watchlist parses its fields once per page. Projection component: **25.5 → 12.5 µs** (−51%) at 500 rows; end-to-end −2…−4% at 500 ids, noise at 24; 48+8 golden scenarios byte-identical.
- **Genre-grouped browsing probes each title's genre once instead of twice** — the order term is a single coalesce expression with the blob sentinel after every genre id. A 24-row genre page on the real catalog: **2.33 → 1.33 ms** (−43%), full 3,987-id order identical.
- **Random discovery probes long enough to usually avoid the full scan** — the rejection-sampling budget is 256 probes (measured probe cost × the ledger's fallback cost) instead of a fixed 24: at 40k rows and 1% candidate density the pick averages **9.59 → 4.20 ms** (−56%, median 12.0 → 2.59 ms, −78%) and the fallback rate drops **79% → 7.5%**; the distribution stays uniform and dense picks are unchanged.
- **Title actions come from one count probe** — `include=actions` reads the media-file and enabled counts in one aggregate instead of hydrating up to 500 files. Route median at 300 files: **414 → 154 µs** (−61%), the actions sub-path **3 → 1** statement; 12 golden scenarios byte-identical.
- **Genre facets stop counting distinct titles** — the junction primary key makes each title unique per genre, so the facet aggregates with `count(*)` while the library facet keeps its distinct count. Shipped genre facet: **4.18 → 3.18 ms** (−24%), raw SQL −31%, no temp B-tree.
- **`include=state` stops re-evaluating its CTEs per requested id** — the id and playable sets are materialized once, the episode ranking seeks per playable episode, and three correlated counts became grouped aggregates. A 500-id page: **14,245 → 3,596 µs** (−75%), 100 ids −39%, 24 ids −22%; 20 golden scenarios byte-identical.
- **Folder-first browsing probes each title's folder path once instead of twice** — the order term is a single `coalesce(folderPath, blob sentinel)` expression, with the sentinel provably after every text path. A 24-row page on the real catalog: **87.5 → 45.1 ms** (−48.5%), full 3,987-id order identical.
- **The playback overview prepares its episodes once for both selections** — smart-play and next-episode share one ordered, grouped input, with the old follow-up selection kept only where the two orders genuinely differ (specials): overview **57.5 → 48.7 µs** at 100 episodes (−14%), **197.9 → 167.4 µs** at 300 (−12%); 17 golden scenarios and 4,000 fuzz trials identical.
- **The episode queue groups files once per request** — the grouped files and the progress map are threaded through the queue builders instead of being rebuilt three times: up-next **63.4 → 32.1 µs** (−49%), neighbors and progress −48% at 300 episodes; 10 golden scenarios byte-identical.
- **Preference getters stop re-parsing the same cached rows** — parsed and normalized derivations are memoized per cached rows object (and per stored ordering), invalidated exactly when rows are replaced: worst case **2,495 → 0.155 µs** per read, episode-order resolver **8.69 → 0.03 µs**; a 1.17 MB golden output is byte-identical.
- **Recording the end of a playback session is one insert** — the read-then-insert transaction is replaced by the existing conflict-arbitrated insert: **3 → 2** statements (the transaction's begin/commit also gone), wall **−55…−58%** per session end; 8 golden scenarios byte-identical.
- **Watch-status pages read a lean aggregate instead of the whole smart-play batch** — one SQL statement returns only the counts and latest progress the status needs (the full batch stays for its other consumers): **6.52 → 2.95 ms** per page (−55%), transferred payload **2.04 MB → 8.6 KB** (−99.6%); 23 golden scenarios byte-identical.
- **Smart-play builds a display only for the suggestion it returns** — per-file display objects, a second identical sort and redundant copies are gone: **32.2 → 9.3 µs** at 100 episodes (−71%), **90.7 → 26.0 µs** at 300, a 50-title batch **−72%**; 25 golden scenarios byte-identical.
- **Starting a download does a third of the cleanup work** — leftovers are cleared before one directory creation, an absent output returns before the write lock, and a present file is unlinked and its empty parents pruned: **3 → 1** statements, **10 → 7** syscalls, **0.235 → 0.094 ms** per fresh run (−60%); 17 cleanup scenarios unchanged.
- **Smaller image variants are derived from a cached larger one** — the smallest cached variant at least as wide (same height class, quality and source version) is re-encoded instead of the original: 600w with a 1000w cached **94.8 → 57.2 ms** (−40%), 300w **40.3 → 15.6 ms** (−61%). Derivation is one generation deep and invalidates with its parent.
- **A room message is serialized once instead of per member** — one wire event, one seq and one replay entry per user scope are dispatched to every connection. Small payload **33.5 → 9.8 µs** (3.4×), 4 KB **68.1 → 11.6 µs** (5.9×), stringify calls per message **129 → 4**; clients see the shared seq (documented), everything else byte-identical.
- **Title and season artwork refresh at the same time** — both image phases now run concurrently and settle together (single error rethrown unchanged, double failure as an `AggregateError`, a shared cancellation once): harness **181 → 120 ms** per refresh.
- **An image manifest is written once per title instead of three times** — entries are collected after stable-path placement and flushed as one durable write before the DB rows are replaced (the manifest-before-row invariant is kept). Durable writes **3 → 1**, fsyncs **6 → 2**: tmpfs **0.645 → 0.220 ms** per title, with a 5 ms fsync-injected disk **31.3 → 10.4 ms**.
- **Trickplay retries a failed batch with one ffmpeg spawn** — the failed frames of a batch are retried together (chunked at the batch limit) instead of one spawn per frame: with 5 failed frames **198 → 45 ms** (−77%), a sprite-wide 25-failure case **43 → 23** spawns; frame bytes and outcome sets are identical.
- **Season artwork policy is resolved once per sync, not per episode** — a 180-episode show drops from **360 → 2** statements and **37.8 → 0.6 ms**; outcomes are identical, with a mid-batch policy change now documented as a batch snapshot.
- **The sidecar-artwork stamp cache grows with the library instead of thrashing** — sized from available RAM (10k entries/GiB, min 2,048, max 20,000; unknown RAM keeps the old size). A repeat pass over 10,000 titles re-encodes **20,000 → 0** JPEGs, for at most ~8 MiB of cache (~0.4% of a 2 GiB host).
- **Plugin frame and sprite extraction share the heavy-subprocess budget** — their ffmpeg batches now take the same semaphore as analyses: two concurrent sprite builds peak at the budget (4 → 2 processes) instead of oversubscribing, a single caller is unchanged, and frames/sprites are byte-identical.
- **A season queue loads library policy once instead of per episode** — path-policy entries are loaded once per operation and the route access checker resolves the profile policy once, with hook and transaction still per episode. 10-episode season: **95 → 86** statements; per-episode outcomes and order are pinned byte-identically.
- **Downloads no longer upscale SD sources** — the re-encode filter caps the scale at the source size (even-truncated, aspect preserved) while the shared frame-extraction filter is untouched. Encode: 640×360 **2.11 → 0.58 s** (−72.5%), 854×480 **2.15 → 0.99 s** (−53.7%), output size ~−1%; the dimension matrix is pinned with real ffmpeg runs, portrait and odd sizes included.
- **Image downloads resolve each host once per burst** — bulk image fetches share the bounded 60 s DNS cache the plugins already use: lookups for 10 fetches to one host **10 → 1**, warm-resolver time **1,080 → 115 µs**; every cached address is still re-vetted before use.
- **The retention sweep resolves a page's source paths once** — one chunked prefetch feeds every row's file removal and other-completed check (still evaluated per row under the write lock). A 500-row page: **2,502 → 1,003** statements (−60%), wall **~−20%**; 12 golden scenarios byte-identical.
- **Bulk download actions overlap their filesystem work** — cancel/delete/retry run through the bounded IO concurrency with per-item error isolation. 50 jobs: cancel **10.1 → 5.9 ms** (−41%), delete **9.0 → 5.9 ms** (−34%); per-item results byte-identical.
- **The orphan sweep reads the download tree in parallel** — directory listings and manifest probes run concurrently within the IO budget while keeping traversal order; removals stay sequential. Listings **3.2–3.7×**, manifest reads **2.5–2.8×**, the whole sweep **~1.7×** faster, with byte-identical output.
- **Profile-less requests stop reading the database once the account is known open** — the "fully open" verdict is cached for 10 s on the existing profile cache (gated verdicts and errors are never cached, profile writes invalidate immediately): **1 statement → 0**, **15–23 → 0.2–0.4 µs** per request.
- **Creating a download runs half the statements** — one combined active check, one source read threaded through, and the result view built from the inserted values. `prepare`: **15 → 7** statements (−53%), fresh download **19 → 11** (−42%), a 10-episode season **175 → 95** (−46%); all combination-order outcomes pinned before and after.
- **The `..`-name glob runs alongside the main walk instead of after it** — both globs stream concurrently with the same patterns and admission order, so detection of two-dot names and hidden-directory pruning are unchanged: glob wall **−40%** on multicore (neutral pinned to one core), end-to-end scan **−7…−11%**; exact order parity on 4,545 files.
- **The downloads list counts without joins it does not need** — the COUNT joins only what its filters reference, so an unfiltered count reads the covering profile/created index: **10.2 → 0.32 ms** at 20k rows (−97%), **0.74 → 0.03 ms** at 2k; filtered counts are identical across 14 pinned cases and a 12-case scale parity run.
- **Download adoption works in batches instead of per artifact** — manifests read concurrently, media rows and owned pairs loaded in chunks, and one insert per adopted item. At 1,000 artifacts: dry run **3,000 → 2** statements (**~459 → ~30 ms**), applied **5,000 → 1,002** (**~597 → ~66 ms**); a conflict with an owned row beyond the old 500-row cap is now reported instead of silently duplicated.
- **Confined path checks resolve their roots once per minute instead of per call** — a bounded 60 s / 32-entry cache keyed by the root tuple (shared in-flight resolution, failures never cached) serves the per-request resolvers: 1 root **24.6 → 12.9 µs** (−48%), 3 roots **−56%**, concurrent wall **−55%**. Staleness stays fail-closed: a repointed root can only deny the new target, a deleted root never yields an escape, and a settings change applies immediately; `relocate` opts out.
- **Trickplay adoption resolves its root once per batch** — one confined-path resolver is reused for the serial artifact loop instead of a fresh one per artifact: **25.9 → 13.4 µs per artifact** (−48%), with every confinement decision identical.
- **Plugin-UI assets reuse their resolved paths** — a bounded cache keyed by plugin dir + entry serves the resolved root/entry and a segment scan replaces the split-based `node_modules` test. Derivation: **785 → 410 ns** (−48%), SPA fallback walk **−27%**; 28 golden rows identical.
- **The scanner stops rebuilding strings it can slice** — an allocation-free segment scan replaces split-based ignore checks, root prefixes are stripped once and sliced per file, and canonical paths skip `resolve()`. Ignore check **−35%**, fixed-name check **−52%**, relative+normalize pipeline **−57%** (~0.3 µs per admitted file); the filesystem-walk benchmark is **−3.5%** p50, with a ~470-case corpus and the fixture tree byte-identical.
- **`isSubpath` compares canonical paths without resolving them** — a boundary compare replaces two `resolve()` calls on the canonical fast path: child **314 → 65 ns** (−79%), root parent **228 → 32.5 ns** (−86%), fallback unchanged; 442,225 path pairs identical.
- **Compat dispatch builds the target URL as a string instead of parsing it twice** — the authority is sliced from the already-serialized source URL with a fallback for paths that need real URL normalization, and search params come from the shared cache. Typical GET rewrite: **1,371 → 1,186 ns** (−13%), POST **1,289 → 984 ns** (−24%), search-params read **390 → 28 ns**; 31 golden request cases byte-identical.
- **The library watcher resolves each event path once** — the canonical path is computed a single time and reused for both the own-write suppression check and the changed path, with a resolve fallback for non-canonical names. Per event: **836 → 305 ns** (−63%); 33 golden event cases identical.
- **Existence checks answer a hit with exists() instead of a full stat** — a present file takes **10.76 → 1.63 µs** (−85%), a 100-probe workload **−83%**; misses and directories still fall back to the stat classification, so missing/unavailable/directory answers are unchanged, including degraded roots.
- **The orphan-sidecar report derives each folder's document keys once** — a per-build memo replaces 4× recomputation per file. Ownership index: **~2.9–3.1× faster** (−65…−67%) at 100k files; the full report output is byte-identical.
- **Storage-health finds the mount root without scanning every mount** — mounts are prepared once per refresh, sorted longest-first with precomputed prefixes, and the root is resolved once per operation. Distinct path: **1,070 → 160 ns** (~7×), through the service **1,171 → 288 ns** (~4×), 20k paths **24.5 → 5.6 ms**; 600 mount/path cases identical.
- **The compat layer stops decoding bodies nobody reads** — request bodies are parsed lazily, one shared decoder is reused and an unchanged body is forwarded as its original bytes. Raw upload dispatch: **3,083 → 54 µs** at 1 MB and **26,016 → 648 µs** at 8 MB; a 12.6 KB JSON bulk request is **−21%** end to end.
- **Image requests stop paying a full stat to re-confirm what realpath proved** — a bounded exists with a stat fallback keeps every outcome (directory rows, races, degraded storage) at **38.0 → 29.7 µs** of filesystem work per request (−21–22%); 10 golden cases identical.
- **NFO reads and watcher checks make one metadata call instead of two or three** — a bounded lstat replaces the stat+lstat pairs, closing an unbounded-lstat hang on dead mounts. Per NFO document: **3 → 1** metadata calls, wall **−41%** (load) / **−30%** (read); watcher-changed file: **−50%**; 13 golden cases identical.
- **Hook-change validation walks keys in order instead of building a Set** — two loops over the original and changed keys keep the same first-error field. A 2-key candidate: **80 → 22 ns** (−72%), 8-key: **290 → 95 ns** (−67%); 29 golden cases byte-identical.
- **Publishing an event with no subscribers allocates nothing** — a synchronous handler-table check returns before any promise work. No-subscriber publish: **~80–100 → ~2–4 ns**; with a subscriber the cost is unchanged, and 9 golden cases (silence, logs, delivery) are identical.
- **Synchronous plugin handlers skip the timeout race** — bus dispatch checks for a real thenable before racing against a timer, so a sync handler returns directly. Dispatch expression: **274–342 → 74–93 ns** (−68…−78%), whole-bus sync dispatch **−11…−48%** per shape; async is unchanged, 48 golden cases byte-identical with per-site timeout messages.
- **The hook bus streams its handler table** — handlers are iterated without materializing an entries array, the timeout label is hoisted and clones happen lazily: **~28 ns (~3.5%)** less per noop hook, 16 golden cases identical.
- **Realtime byte lengths are computed in one scan** — the legacy envelope length is derived arithmetically from the compact frame instead of slicing and re-scanning it, and replay trimming reuses the serialize timestamp. Small event: **105.5 → 18.2 ns** (−83%), 4 KB: **208 → 125.5 ns** (−40%); 11 golden frames byte-identical.
- **Plugin events with one subscriber skip the worker pool** — a sole handler is dispatched directly with the same timeout and error logging. One sync handler: **1,155 → 758 ns** per emit (−34%), async the same; two handlers unchanged; 15 golden cases identical.
- **A playlist cache miss rewrites and parses in one scan** — segment URIs are emitted while the playlist is parsed, with the old rewrite kept as a fallback for exotic input. Miss at 1,800 segments: **379 → 277 µs** (−28%) for a tagged generation, **334 → 209 µs** (−38%) without one; 60 golden rows and 4,000 fuzzed playlists byte-identical.
- **Blob responses skip the compression negotiation they never used** — segments and playlists returned as Blob hit an early return instead of being unwrapped and stringified only to be discarded. Playlist Blob: **2,107 → 1,823 ns** (−13%), segment Blob: **2,032 → 1,741 ns** (−14%); 12 golden response rows byte-identical, string/JSON controls unchanged.
- **Segment serving skips two small allocations per request** — the access guard reads the cache before falling back to `getOrSet`, and response headers are assigned directly instead of iterating an entries list. Guard hit at cache level: **~52 → ~25 ns**; header build: **~178 → ~88 ns**; decisions and headers identical, one loader call per miss preserved.
- **Segment and playlist existence checks stop building full stats** — a bounded `exists()` behind the same storage-health gate replaces the stat probe. Existing file: **~10 → ~1.65 µs**, missing: **~12.5 → ~2.2 µs**, about **7.6 µs less per segment request**; outcomes identical, including degraded storage.
- **Keyframe lookup parses each packet once** — the cache-hit path fuses the filter and the pick into a single bounded pass instead of parsing every packet twice and allocating an intermediate array. 600 packets: **21,592 → 9,064 ns per pick** (−58%, 2.38×); 232 golden cases identical.
- **Playlist reads share one cache entry** — the streaming manager and the cushion waiter now pass the session generation like the playlist service does, so their reads hit the generation-keyed entry instead of forcing a re-read and re-parse. Five interleaved reads: **~5 misses / 2.3 ms → 1 miss + 4 hits / 0.52 ms** on an 1,800-segment playlist; raw, rewritten and analysis outputs are byte-identical.
- **CAST link signing derives its key once per secret** — the HKDF output is memoized like the existing secret crypto helper. Mint: **~1,490 → ~585 ns** (−62%), full verify: **~1,890 → ~1,014 ns** (−46%); tokens are byte-identical, including after a secret change.
- **Audio-start offsets are cached per file version** — a bounded cache keyed by path, version signature and stream indexes keeps successful ffprobe results, so a create/switch after the shared probe cache evicted no longer respawns ffprobe: **3 spawns / 31–33 ms → 0 / 0.02–0.06 ms**; offsets, version busts, failed-probe retries and eviction are pinned by tests.
- **Filename parsing stops rebuilding its patterns per name** — the provider-tag pattern is memoized, bracket and series-marker prefilters skip the scans that cannot match, the scene-noise strip is reused on the fallback path and years are scanned without match objects. Cold parse: **~2,080 → ~1,312 ns** (−38% paired under load); 2,613 golden names identical.
- **Request identity keys are built once, not twice** — the dedup and response-cache middlewares share one key per request: the method-prefixed slot derives from the plain slot in the same cache entry, and array joins became template literals. Both-slot build: **425 → 286 ns** (−30%), representation key **134.5 → 86.5 ns** (−36%); a 21-row key matrix is byte-identical.
- **S3 backup uploads no longer buffer the whole backup in memory** — the PUT body is streamed with its declared content-length instead of handing Bun the whole file, which it reads entirely over TLS. Uploading a 256 MiB backup: peak RSS **~548 MiB → ~39 MiB**, wall **375 → 200 ms**, with identical bytes and SHA-256 received.
- **Episode ordering stops allocating per comparison** — the comparator reads fields directly instead of building temporary key objects, the manual rank is loop-built and the continue-watching builder fuses its filters into one pass. Ordering a 300-episode series manually: **−12%**; building continue-watching for a 300-episode title: **−26% to −29%**; HTTP unchanged.
- **SQLite uses two helper threads per connection instead of four** — sorts never gained from more than two, and the two connections could claim all eight worker threads Bun has. Census, ANALYZE, sorts and `CREATE INDEX` are unchanged within noise.
- **Hook candidate validation returns early when nothing changed** — an identity result skips the key-set scan and deep comparison, while a transformed candidate is still fully validated. Per call: **~87 → ~10 ns** for a seek-shaped candidate, **~435 → ~6 ns** for a 12-key one.
- **The filesystem listing sorts with one cached collator** — the options-object `localeCompare` built a collator per comparison. Sorting 120 names 200 times: **133 → 4.6 ms** (~29×), 2,000 names ~20×; order identical.
- **Caches scale their minimums with available memory** — below 2 GiB every weighted cache floor shrinks linearly with installed RAM instead of keeping its 2 GiB minimum, and unknown-RAM defaults now take the small-host values everywhere. At 1 GiB the summed floors drop **73 → 40 MiB** (probed retention **48.9 → 24.3 MiB**), with throughput and warm hits unchanged; at ≥2 GiB the numbers are identical.
- **Directory and NFO caches account for their real memory** — listing entries are weighed by their actual per-entry cost instead of the name length alone (2.6–14.4× under before), and the NFO locator's folded name map is built only on the first case-insensitive lookup. Exact-only NFO lookup: **−50% heap, −22% time**; at the 8 MiB budget the listing cache now admits ~8.8 MB of heap instead of ~48 MB.
- **Trickplay storage migration updates artifacts in batches** — one CASE statement per chunk instead of one UPDATE per row, with the transaction preserved. Per generation: **5–100× fewer statements** and **10–27% less wall time**, with identical final rows.
- **Re-syncing an unchanged provider no longer writes** — the upsert only updates when a value differs, and ids skipped by the update are read back. A 500-row identical batch: **20,602 → 0 WAL bytes** (providers) and **32,962 → 0** (named entities), every id still returned; changed values still update.
- **Nested person payloads validate their shape once per payload** — the nested person check latches after the first well-shaped item, like the outer relation check. Crew payloads: **−28% to −43%** on the production revive flow (96 and 999 items), output byte-identical.
- **Image downloads no longer idle the encoder** — the outer image-pipeline limit is now I/O concurrency while the sharp semaphore alone bounds encodes, so provider downloads overlap other images' encodes. 50 images (300 ms download, 50 ms encode, cap 2): **8.78 → 1.56 s** (5.6×), peak concurrent encodes unchanged at 2.
- **Cache lookups return the stored entry instead of a new wrapper** — the private lookup no longer allocates a `{hit, value}` object per read, keeping stats, expiry and LRU order in the same order. Warm 10k-entry hit: **~50 → ~46–48 ns/op** (−4–7%), other cache-reads units unchanged.
- **Title sort keys fold through a lookup table** — each character is folded by code unit from a table built once, instead of a per-character map lookup and string-iterator walk. 200 passes over 5,102 titles: **212 → 73 ms** (2.9×), zero order mismatches against the SQL expression.
- **Reading a server setting no longer allocates** — resolved values are cached in a private table keyed on the settings revision and rebuilt on write, with array values still cloned on read. A scalar setting read: **27.4 → 5.8 ns** (4.7×), an array setting **41.3 → 18.8 ns**, the pagination default getter **25.4 → 5.9 ns**; http bench unchanged.
- **JSON relation items validate their shape once per payload** — after the first well-shaped item the parser only checks that later items are records, so a 96-item crew payload validates its keys once instead of 96 times. Flat 15-key payloads: **−34%**, wide 30-key payloads: **−38%**, revived output identical.
- **Downloads run in parallel across profiles and share the ffmpeg thread budget** — the downloads worker no longer runs one job at a time, and concurrent downloads split the thread budget instead of each taking all of it (a single download still gets the whole budget). Four 720p encodes: **4.73 → 2.92 s** (−38%), HTTP probe p95 unchanged.
- **File waiters share one poller per directory** — a hundred playlist/segment waiters used to arm a hundred intervals and probe the filesystem a hundred times per tick; now one ref-counted poller probes each pending file once. At 100 waiters: **99% fewer wakeups, 96.5% fewer probes**, single-waiter behavior unchanged.
- **XML sidecar parsing is bounded by bytes and cheaper across threads** — the parse queue is capped by input size (8 MiB) instead of request count, dispatched input is released immediately, the deadline no longer includes queue wait, replies travel as JSON, and large hosts use up to two parse workers. A 3×4 burst of 2 MiB NFOs: **1,042–1,104 → 578–583 ms** (−45%); `smol` was measured and rejected.
- **The worker poll asks one question instead of 24** — pending worker ids are probed with a single `json_each` EXISTS statement pinned to the claim index. Poll statements: **24 → 1**, repository poll p50 **0.29 → 0.03 ms**.
- **Genre filtering with `all` stops at the first miss** — one indexed EXISTS per genre instead of a grouped count over every title. Real-catalog page: **3.98 → 1.71 ms** (2.3×, up to 4.2× for five genres), 50k-title bench **45.6 → 15.6 ms** (2.9×); repeated-id results are unchanged.
- **The sampling profiler no longer taxes every request at 1 ms** — it samples every 10 ms, which still yields ~50 samples for a 500 ms block. Idle CPU over 60 s: **187 → 71 ms** (−62%), busy-loop sys CPU **−82%**, catalog browse **+4.4% req/s** (`--strict`: faster), block-culprit attribution intact (10/10).
- **Cached response bodies are stored as bytes** — a UTF-8 body is kept as a byte array instead of a JS string, which JavaScriptCore doubles whenever any character is above U+00FF, and compressed variants encode from those bytes. 128 cached unicode responses: **15.56 → 9.50 MiB heap** (−39%), ETags and response bytes unchanged; ASCII bodies are unaffected.
- **The recommendation census keeps less memory** — document frequencies live in sorted interned id arrays with compact count arrays instead of a map of prefixed strings, and branch reads stream instead of materializing. A 172k-entry census: **20.2 → 12.25 MiB retained** (−7.8 MiB), with the rebuild ~25 ms slower and the one-time snapshot load ~58 ms slower; the DF output is byte-identical.
- **Playback-critical work no longer waits behind a scan flood in the worker pool** — pool slots are handed out round-robin with a rotating start and one slot reserved for protected workers, and a poll only spends budget on jobs it actually claims. A `stream-init` job enqueued during a 32-job flood: **~973 ms → ~4 ms** to start (max ~6 ms); a fully blocked worker no longer starves others (**never started → ~8 ms**); flood throughput unchanged (32.6 → 32.9 jobs/s).
- **The FFmpeg stderr tail stays linear** — the retained tail drops its oldest chunk by advancing a cursor instead of shifting the array on every chunk. Trimming a 2,000-chunk stream capped at 64 KiB: **88.3 µs → 20.1 µs** (×4.4, `bun run benchmark micro`).
- **Releasing a worker slot no longer copies the running map** — the check for another live execution of an operation iterates the map in place and stops at the first match. Slot release with 1,000 running executions: **15.5 µs → 2.3 µs** (×6.8, `bun run benchmark micro`).
- **Subtitle sniffing reuses one decoder** — the content-type sniff no longer allocates a `TextDecoder` per call. Decoding a 512-byte head: **107 ns → 91 ns** (×1.17, `bun run benchmark micro`).
- **Discover snapshots serialize once** — encoding a snapshot now reuses one serialized view for the checksum, the stored envelope and the cache weight instead of serializing the same view three times per candidate. Encoding a full view: **2.37 ms → 0.84 ms** (×2.8, `bun run benchmark micro`); snapshot write p50 **0.80 ms → 0.38 ms** (`bun run benchmark discover-snapshots`).
- **Catalog filter options are computed once for every viewer** — the values depend only on catalog content, so one global entry now serves every session instead of each session recomputing them behind its private response cache; it stays fresh for five minutes and a catalog or library write refreshes it in the background while the previous values are still served. Request path at 5,000 titles: **26.7 ms → 0.001 ms p50** (`bun run benchmark db-audit`); the cold read is unchanged.
- **Facet counts are cached for every facet set** — only the default six were cached, so a request for any other set recounted everything; every requested set now shares the same bounded 45-second cache, keyed by viewer, filters and facets. Request path with ten facets at 5,000 titles: **14.1 ms → 0.01 ms p50** (`bun run benchmark db-audit`); the uncached count query is unchanged.
- **Large NFO sidecars no longer freeze the server** — documents above 512 KiB are parsed on a worker thread, so a library scan keeps answering requests; the parse itself is unchanged and falls back to the main thread if the worker fails. A 1.96 MiB NFO: longest event-loop delay **155 ms → 2.7 ms** (58× lower, `bun run benchmark xml-sidecar`), with parse throughput unchanged.
- **Image maintenance and adoption stop waiting file by file** — orphan deletions, manifest reads and the stat+hash phase of adoption now run with the server's bounded I/O concurrency, and adoption hashes each image as a stream instead of loading it whole. 200 images of 100 KiB: adoption scan **26.7 ms → 20.5 ms p50** (−23%), orphan purge **9.9 ms → 6.7 ms p50** (−32%) (`bun run benchmark images-io --compare-baseline --strict`).
- **Title sorting no longer folds the title for every index** — the folded key is stored once in two columns that the existing derived-column writers keep in sync, so a metadata write maintains plain-column indexes instead of evaluating a 136-replace expression eight times. Inserting 5,000 titles: **251 ms → 26 ms** (×9.7, `bun run benchmark sort-key`); index size is unchanged and the database grows 5.1% for the stored keys.
- **Plugin extension points stop copying the same payload twice** — a hook or operation chain skips the extra clone when a plugin returns the already-frozen input or when no further plugin runs, and a phase with no plugins returns without cloning anything. Micro-benchmarks: hook chain with 3 hooks **43.9 µs → 21.9 µs** (×2.0), one before-handler **32.4 µs → 10.6 µs** (×3.1), empty before-phase **9.5 µs → 0.022 µs** (×434) (`bun run benchmark micro`).
- **Large NFO parses reuse one worker** — the XML parse worker starts once and serves later documents instead of being spawned and torn down per file, with a bounded queue and a per-request deadline, and an idle worker no longer holds the process open. A 1.96 MiB NFO: parse p50 **~166 ms → ~150 ms** while the longest event-loop delay stays **~10 ms** (over 100 ms inline) (`bun run benchmark xml-sidecar`).
- **History exports stream in batches** — the export encodes and enqueues 50 rows at a time instead of one tiny chunk per row. Encoding 200 rows: **86.6 µs → 74.5 µs** (×1.16, `bun run benchmark micro`); the exported bytes are unchanged.
- **The response cache weighs a body without re-counting its bytes** — the UTF-8 length is stored when the body is cached. Weighing a 24-item catalog body: **77 ns → 26 ns** (×3.0, `bun run benchmark micro`).
- **Image variant invalidation looks up one bucket instead of scanning the cache** — a per-image index is kept in step with the cache's evictions. Invalidating one image among 1,024 entries: **10.7 µs → 2.7 µs** (×3.9, `bun run benchmark micro`).
- **Retention sweeps give the event loop back sooner** — the shared prune deletes 250 rows per statement instead of 500 and yields after a 2 ms slice instead of 8 ms. Over 50,000 expired sessions the longest stall drops **9.5 ms → 3.4 ms** (−64%) while the background sweep takes about 21% longer in total (`bun run benchmark db-audit`).
- **The subtitle cache sweep no longer pays a first-use CPU benchmark** — the CPU speed factor is measured at startup instead of during the first sweep, and subtitle id lookups run in batches of 250 with a yield between them. Longest stall over 400,000 subtitle rows and 2,000 files: **13.0 ms → 2.2 ms** (−83%) (`bun run benchmark db-audit`).
- **Global search ranks candidates in one bounded pass** — the ranking keeps only the best page-sized entries while iterating instead of building and sorting the whole candidate list. Ranking 120 candidates into a page of 24: **34.6 µs → 27.4 µs** (median of 8 runs, −21%, `bun run benchmark micro`).
- **Universal search stops joining person rows just to read their poster** — each person hit now comes straight from the FTS index or the covering prefix index, and the poster is resolved only for the rows that reach the page. On a real 5,102-title, 289,542-person catalog: "star" **3.57 ms → 3.02 ms p50** (−15%), typo "str" **7.07 ms → 5.22 ms p50** (−26%), with identical results and totals (`RV_SEARCH_DB=… bun run benchmark universal-search`).
- **Title matching uses indexed loops in the bigram comparison** — the per-code iterator and repeated table lookups are gone, and the hash tables are read once per comparison. Comparing 32 title pairs: **2.23 µs → 1.80 µs** (median of 4 runs, −19%, `bun run benchmark micro`).
- **Letter browsing keeps its index seek** — browsing by a letter now ranges over the stored folded sort key instead of re-evaluating the title expression. The plan changes from `SCAN metadata USING INDEX …` to `SEARCH … (sort_title_key>? AND sort_title_key<?)` (`bun run benchmark query-plan --strict`), and accented first letters browse under their base letter.
- **Worker polling stops rescanning the whole due backlog every second** — each poll probes the registered workers with an indexed lookup, and the full scan that discovers unregistered workers runs once a minute. With 16,212 due jobs: **0.71 ms → 0.32 ms per poll** (`bun run benchmark workers`).
- **Sorting files by resolution no longer runs a subquery per file** — the default video height is stored on the file row, maintained by the stream writers and filled at the first start after the update, so the sort seeks an index. Sorting all 19,052 files by resolution: **12.6 ms → 0.03 ms p50** (−99.7%, measured on a real catalog copy).
- **Admin analytics reads the plays window once** — totals, leaderboard, recent plays, distribution and top-played are computed from one load of the window instead of five scans of the same union. 96,960 plays in a 90-day window: **1,174 ms → 289 ms p50** (−75%), with identical results.
- **The outdated-image sweep returns at once when nothing is outdated** — a covering-index probe runs before the keyset walk. With 206,797 images all current: **36 ms → 0.001 ms p50**.
- **Similar titles are ranked once per title, not per page** — the ranked id window is cached per title and sliced for the requested limit and offset, so a second page shape skips the scoring query. Asking the same title at limit 12 then 24: **6 → 4 statements** (scoring 2 → 0), **2.1 ms → 0.5 ms p50** (`bun run benchmark query-count`).
- **The recommendation census parses its snapshot once per file version** — later loads reuse the parsed maps while the file is unchanged. A 14.6 MB census: second and seed-path loads **~52 ms → 0.02 ms**, cold unchanged at ~48 ms.
- **Universal search reuses the named-entity matches across pages and repeated terms** — keyword, company, collection and genre matches are cached per term in a bounded 10-minute cache, so page 2 and a repeated term skip their scans. On the real catalog: typo "str" **5.23 ms → 3.92 ms p50** (−25%), "star" **3.04 ms → 1.60 ms** (−48%), no-hit **1.47 ms → 0.20 ms** (−87%), with identical results and totals.
- **The admin disk walk stops holding every image path in memory** — directory sizes are statted in rolling batches during the walk instead of materializing two full path arrays. A 200,000-file tree: peak heap growth **19.3 MB → 7.4 MB** (−62%), peak RSS growth **67 MB → 36 MB**, and the walk is 7–10% faster.
- **The crew census pages its credits instead of loading 489,000 rows at once** — the background path walks the covering index in 5,000-row keyset pages and yields between them. Longest event-loop stall: **69 ms → 3.3 ms** (21× lower), at 8–11% more wall time on a background path; the resulting weights are identical.
- **Trickplay stats stop multiplying files by their artifacts** — two count-distinct aggregates over an 87,596-row join became one conditional EXISTS aggregate that seeks per file. Over 19,052 files: **34.8 ms → 4.42 ms p50** (7.9×), with identical totals.
- **Discover fallback ranks by the stored rating instead of re-windowing every rating row** — the cold-start and small-catalog candidate reads order by the denormalized rating value, and votes and max value are fetched only for returned titles. Both types at 100 candidates: **9.95 ms → 1.69 ms p50** (6×); TV shows **5.2 ms → 0.40 ms** (12.7×); the ranked set is unchanged at 100 and differs only in near-ties at higher limits.
- **The crew document-frequency census streams the covering index** — per-job slices replace a `GROUP BY` with two temp B-trees. Branch cost **42.6 ms → 27.9 ms** (−35%) with an identical document-frequency map.
- **Subtitle pre-extraction checks the cache with one directory scan** — the scan supplies the cached path set and byte total, and the per-file sidecar probe runs only on a scan miss. A fully cached 2,000-candidate pass: **47–71 ms → 23–28 ms** of probes (−63% on tmpfs), with identical extracted targets.
- **The orphan-image purge stops stalling the loop while it lists images** — identifier pages yield as they are read, the sweep runs beside the manifest and filesystem walk, and only on-disk cache prefixes are probed. Longest event-loop gap during a dry-run purge: **~100 ms → at most ~12 ms**, at +30% wall time for the background worker; the reported candidates are identical.
- **Fuzzy title distance runs in a banded scratch buffer** — the bounded Levenshtein keeps two reusable int rows instead of allocating full-width arrays per call, precomputes the target codes and only walks the diagonal band the distance cap allows. Comparing 64 title pairs: **95.9 µs → 29.8 µs** (×3.2, `bun run benchmark micro`), with 145,645 reference cases identical.
- **Recommendation cosine similarity stops iterating maps** — the smaller weight map's entries are cached as parallel key/value arrays per vector, so a dot product reads them by index while keeping the summation order. 20,000 dots: **10.26 ms → 5.26 ms** (×1.95, `bun run benchmark micro`), bit-identical results.
- **An unchanged metadata refresh stops rewriting its relations** — cast, crew, named relations, people and provider links are compared with the stored rows and only the changed ones are written. An identical refresh of one title: **20,971 → 0 WAL bytes** and **33 → 14 statements** per call (−58%), **2.5 → 0.96 ms** (−62%), with the stored state byte-identical.
- **Worker progress stops rewriting an unchanged percentage** — an update that floors to the percent already stored no longer writes the job and operation rows or broadcasts a frame, while 100 always lands. One thousand identical updates: **101 → 2 progress writes** and **~416 KB → 8 KB of WAL** (−98%).
- **Backup replication stops re-hashing the whole backup** — the inspection remembered from verification is reused, and the S3 upload signs with the manifest hash instead of reading the file again. Source hash passes per backup + replication: **3 → 2** locally and **4 → 2** over S3 (≈632/843 MB → 422 MB hashed for a 201 MiB backup, ≈1–2 GB saved at 1 GB).
- **The unused people popularity index is gone** — no query sorts people by popularity, but every person write maintained the index. 20,000-row people writes: **−6% to −11%** time, insert WAL **−11%**, and the database **4.69 MiB** smaller; the accepted people sorts are unchanged.
- **Field selection parses each field string once** — the parts list is reused for the depth, reserved-segment, relation and mask checks, repeated configs are memoized, and universal search no longer parses the same fields twice. A repeated parse: **264–1,856 ns → 20–30 ns** (10–60×), a distinct string **−35%**; 44 parser inputs and the search golden output are identical.

# v1.6.1

### Fixes

- **MP2 audio plays on clients that cannot decode it** — a file with MPEG Layer II audio is copied only for a client that claims `mp2`; every other client, including one that claims only `mp3`, gets an AAC transcode.
- **Titles sort by their base letter** — sorting by title or sort title puts `Łowca`, `Śnieg` and `Żniwa` among the L, S and Z titles instead of after Z, and ignores case. Accents of Polish, Czech, Slovak, German, French, Spanish and Nordic letters are folded; Greek, Cyrillic, Hebrew, Arabic and CJK titles still sort by character code. The first start after the update rebuilds the title indexes, which can take a few seconds on a very large library.

# v1.6.0

### Features

- **Optional host name allow-list** — the new `network.allowedHosts` setting lists the host names the server answers to. Once it has entries, a request under any other host name, such as a page that rebinds a DNS name to the server, is refused with status 421. The list is empty by default, which keeps the check off; IP addresses, `localhost` and the host of the public URL always pass.
- **Local-network origins need an opt-in** — browsers on private addresses and on `.lan` or `.local` names no longer get credentialed cross-origin access by default. An install that never changed `network.trustLocalNetworks` now refuses those origins, including on sign-in and other account requests; turn the setting on to keep the previous behaviour. The server's own origin is always accepted.
- **Plugin role claims need an opt-in** — the new `auth.pluginRoleClaims` setting, off by default, decides whether a plugin identity provider's role claim may promote an existing account to administrator. With it off, claims never change an account's role. An install that relied on a claim promoting administrators turns the setting on.
- **Quick connect shows who is asking** — a TV or device that starts a quick connect code records its browser, its network address and the time. A signed-in user can read these through the new `POST /v1/auth/quick-connect/request` route before approving the code.
- **Library icons** — a library can show a built-in icon named `lucide:<name>` when it is created or updated, or an uploaded PNG, WebP, JPEG or SVG of up to 256 KB through the new `PUT /v1/libraries/:id/icon` route. `GET` serves the uploaded image to any signed-in user, `DELETE` returns the library to its type's default icon, and an SVG that contains script is refused.
- **Plugins can react to library creation and removal** — the new `beforeLibraryCreate` hook lets a plugin rename a new library or narrow its paths, or refuse it. Plugins also receive `library.created` and `library.deleted` events after the change is stored.
- **Plugins can check and adjust sign-ups, sign-ins, accounts and profiles** — the new `beforeUserRegister`, `beforeUserLogin`, `beforeUserCreate` and `beforeProfileCreate` hooks let a plugin normalize a new account's email and name, refuse a sign-up, a sign-in, or an account or profile creation, and change the name or role of an account an administrator creates. A quick connect sign-in and the first profile of a new account pass the matching hook too. A refused action answers with `plugin.hook_rejected`.
- **Plugins receive account and profile events** — `user.registered`, `user.logged-in`, `user.logged-out`, `user.password-changed`, `user.two-factor-changed`, `user.created`, `user.updated`, `user.deleted`, `user.banned`, `profile.created`, `profile.deleted` and `profile.switched` report each change after it is stored, including a password an administrator sets for another user.
- **Every write route has its own rate limit** — each create, update, delete and upload route counts its requests separately, per profile, so a burst of writes to one route no longer uses up the budget of the others. A client that exceeds a route's budget gets `429` with `rate_limit.exceeded`. Uploads allow 10 to 30 requests a minute; ordinary writes such as watchlist, ratings and playback progress allow 30 to 120.
- **Plugins can adjust playback starts and seeks** — the new `beforeStreamInit` hook lets a plugin lower a session's bitrate cap, pick its audio track or subtitle, or force transcoding when playback starts. The new `beforeSeek` hook can change the position a viewer seeks to, and `playback.seeked` reports each seek after it is applied.
- **Plugins can adjust downloads, notifications and settings** — `beforeDownloadQueue` lets a plugin change a download's quality before it is queued or refuse it. `beforeNotificationCreate` lets a plugin rewrite a notification's title, message or data, or mute it. `beforeSettingsUpdate` lets a plugin change or drop the values of a settings update before they are stored. A refused change answers with `plugin.hook_rejected` or `plugin.hook_candidate_invalid`.
- **Plugins receive download, settings, library and rating events** — `download.completed` and `download.failed` report a finished download after it is stored, including a download whose source file is already gone when it would start, `settings.updated` lists the keys an update stored, `watchlist.changed` and `rating.changed` report changes to a profile's watchlist and ratings, and `media.file.reassigned` and `media.file.deleted` report a media file that was moved to another title or removed. A cleared watchlist names every title it removed.
- **A finished download notifies its profile** — when a download completes, the profile that owns it gets a `download_completed` notification linking to the downloads screen.
- **Discovery replies carry only what a client needs to connect** — the listener answers a probe with the server's instance id and address, not its name, version and API contract version. The reply is about half its former size, so a spoofed probe makes the server send far less.
- **Remote-access checks show one deployment tier** — the remote-access diagnostics name the tier the public URL places the server in: Quick (no public URL, or plain HTTP on a private address), Home HTTPS (HTTPS on a local name) or Remote (HTTPS on a public domain). The response leads with a `deployment-tier` check and then carries only the checks of that tier.
- **First-run screen shows the server's addresses** — while setup is required and no public URL is set, the setup status and the bootstrap `setup` block list the server's LAN addresses with its port in `lanAddresses`, and say whether LAN discovery is on in `discoveryEnabled`. A device on the network can open the server from that address.
- **Freezes name their cause in the log** — when the server stops responding for half a second or more, it logs `Event loop was blocked` with the length of the freeze and the functions that were running, ranked by how many samples ended in each. The detector is a sampling profiler drained every 100 ms; it keeps nothing while the server is healthy.

### Fixes

- **Sign-in cookies stay on the host they were issued to** — a session cookie is no longer shared with every subdomain of the sign-in host name. Leaving the new `network.shareCookiesAcrossSubdomains` setting off keeps that behaviour, and an `APP_COOKIE_DOMAIN` value still sets an explicit cookie domain. The server also warns at startup when the public URL is HTTPS but sign-in cookies would be sent without the `Secure` flag, and names the setting to fix it.
- **A locked profile cannot create a freer profile** — a profile whose policy locks switching is refused when it tries to create an unrestricted or less restricted profile, and a restricted profile can no longer change a sibling profile's preferences or avatar. Its own preferences and avatar stay editable.
- **Read-only API keys no longer open administrator screens** — a `read_only` key created by an administrator is now refused on administrator routes, including read-only pages such as the user list, settings and database backups. It still reads the catalog, and a full-scope key is unchanged.
- **Simultaneous download requests no longer duplicate a download** — asking for the same title twice at the same time, from one profile or two, queues one download instead of two, and sharing a finished download while its owner deletes it can no longer leave a finished download whose file is gone.
- **Downloads respect the storage quota before they are written** — a download larger than the space left in a profile's quota is refused when it is queued, waiting downloads count against the quota, and a download is only started when the disk can hold it.
- **Interrupted downloads restart cleanly after a crash or restart** — a download stopped mid-way is written again from the start and finishes, instead of failing because its unfinished file is still on disk; failed downloads also remove their unfinished files instead of leaving them behind.
- **Unfinished downloads no longer linger on disk** — the daily cleanup now also removes unfinished download files that no download refers to, including leftovers from crashes and failures, and removes the empty folders behind deleted downloads. Finished downloads still stay until the retention setting removes them.
- **Waiting downloads are cancelled when access is revoked** — a download queued before its profile was blocked from downloads, its library turned downloads off, the server switch was turned off, or its owner's rating ceiling dropped below the title is cancelled with the reason instead of being transcoded when its turn comes.
- **Smart-download previews follow the profile's limits** — a profile above its rating ceiling or blocked from downloads no longer receives a series' episode list or its counts, and the watched-download cleanup preview counts only that profile's own downloads.
- **Replaced library files are downloaded fresh** — when a library file is replaced in place, another profile asking for the same title and quality gets a new download made from the new file instead of instantly completing with the download made from the old file. An unchanged file still shares the one finished download.
- **Requests from an unconfigured public host name no longer pass the origin check** — matching the `Origin` to the host name a request was sent to is not enough on its own now. The server's own loopback and local-network addresses and names keep working, and a public name works once it is the configured public URL, a listed allowed origin, or a listed host name.
- **Unplayable files no longer retry forever** — a scanned file with no video stream or no duration is now recorded in the library's scan findings instead of being imported as a broken title or failing its import on every scan.
- **Browse by letter includes Polish letters** — choosing L lists titles starting with Ł as well, and the same holds for Ą, Ć, Ę, Ń, Ó, Ś, Ź and Ż under A, C, E, N, O, S and Z. `#` no longer collects them. Sorting by title still places accented first letters after Z.
- **The public health check hides host details** — `GET /v1/health` without `?fresh=true` reports each subsystem's status only. Free disk space, free memory, uptime and the environment name are returned to an administrator asking for `?fresh=true`.
- **Locked admin profiles get the public health result** — an administrator acting through a profile whose policy locks switching no longer receives host details or fresh probes from `GET /v1/health?fresh=true`; the answer matches an anonymous caller's.
- **Paused titles drop finished series** — a series whose episodes are all watched no longer appears in the paused list, even when it was finished out of order or paused before it was marked watched.
- **Finished episodes are not offered as the next episode** — Continue Watching skips episodes already watched and offers the first unwatched one after the current episode.
- **Wrong passwords from one address no longer lock the account for everyone** — sign-in attempts are counted per address, so the real owner can still sign in from another address. The account stops accepting sign-ins once 50 attempts from all addresses land within five minutes.
- **An authenticator code used by one account no longer blocks the same code for everyone** — a code that has signed an account in is refused only when it is submitted again for that account. Repeated guesses at an account's authenticator or backup codes are refused once the account's limit is spent, whichever addresses they come from.
- **Remote first-run setup is refused without a setup token** — with `SETUP_TOKEN_ENABLED` off, the first administrator can only be created from a loopback address on the server's own machine; other clients are refused with `setup.remote_not_allowed`. Enable the setup token to create it from another device, or before a server is reachable from outside its machine.
- **Plugin analysis reads only library and server folders** — an ffmpeg analysis input must be an absolute path to a file inside an active library or a server-managed folder, checked after following symbolic links. An ffmpeg option the server does not know is refused instead of guessed, so a plugin that passes such an option must drop it or ask for it to be added.
- **Plugin provider HTTP needs the same grant as plugin HTTP** — a metadata or subtitle provider's outbound requests now require the `httpFetch` capability, the manifest's request quota and a declared host, as `host.http` already did.
- **Discovery replies have a global budget** — the discovery listener answers at most 20 probes a second in total, on top of the 5 replies per sender address, so spoofed senders cannot multiply the traffic.
- **Locked admin profiles lose admin-only events and plugin admin routes** — an administrator acting through a profile whose policy locks switching no longer receives admin-only realtime events and is refused plugin admin routes with `auth.admin_profile_restricted`.
- **Subtitle lists follow the rating limit** — `GET /v1/subtitles` leaves out subtitles of titles above a restricted profile's rating ceiling before paging, so page sizes and totals count only what the profile may see.
- **Similar titles and artwork choices follow the rating limit** — the similar-titles list and the provider artwork options for a title now apply the active profile's rating ceiling like opening the title itself does. A restricted profile gets a not-found answer for a title above its limit, and similar lists count only the titles it may see.
- **Plugin logins link by e-mail only when the provider verifies it** — a provider identity is matched to the local account with the same address only when the provider reports `emailVerified: true`; an unverified address never signs in to that account. Identities already linked keep their stored mapping. The address a claims mapping returns no longer selects the account.
- **Person biographies follow the library's metadata language** — a biography is fetched in the language of the library that holds most of the person's titles, and the provider's default language when that library sets no override. Each language has its own cached biography, and a refresh keeps the language, as titles do. Providers that ignore the new language hint keep their default language.
- **The web UI's API contract is read from its release line** — a web build without a declared `apiContractVersion` reports the contract of its release line (release `1.5.1` speaks `1.5.0`), so the admin UI no longer reports an older web UI as newer than the server.
- **Quick connect codes stay on the network that started them** — a poll for a quick connect session from a different network than the one that started it is refused with `quick_connect.network_mismatch`, and the device's own poll still works. Networks are compared by IPv4 /24 and IPv6 /64.
- **A title cannot be added to a playlist twice** — adding a title the playlist already holds answers `409` with `playlists.item_duplicate` instead of storing a second copy.
- **Combined updates accept patch-level differences** — installing the server and the web UI together was refused when only their patch versions differed, such as server 1.5.2 with web 1.5.0, although both speak one API contract. The check now compares the contracts, so patch releases of one line install together.
- **Plugin access policies see downloads and subtitles as such** — a plugin access policy was asked with the play action for every media request. Download requests now ask with the download action and subtitle requests with the read action, so a policy that restricts downloads applies to them.
- **Accented stroke letters match their plain form** — a precomposed letter that decomposes into a stroke letter plus an accent (`ǿ`, `ǣ`) kept the stroke letter after normalization, so it matched neither its accented nor its plain spelling. It now folds in one pass, and normalizing twice changes nothing.
- **A rate-limit bucket expires on its own window** — a key reused with a shorter window lost its counter when the shorter window elapsed, although the bucket was still inside the window it was created with. The bucket now expires on its own window, as the sweep and peek already did.
- **Chunking refuses a size that would never advance** — a chunk size of zero or less looped forever; it now throws a `RangeError`.
- **Non-Latin-1 download names no longer fail the header** — a filename with characters above U+00FF (CJK, emoji) made `Content-Disposition` invalid. It is now sent as an RFC 5987 `filename*` with an ASCII fallback.
- **A whitespace-padded content rating is filtered the same way everywhere** — lists trimmed only spaces, while playback and detail checks trimmed every Unicode whitespace, so a rating padded with a tab or a non-breaking space could be hidden from a list yet allowed by id. Both now trim the same characters.
- **Media files whose names start with a dash are probed correctly** — a relative path such as `-movie.mp4` was read as a probe option and the file failed its technical check. It is now passed as the file name.
- **Images stored outside the image folders are no longer served** — an image whose stored location points outside the server's image and cache folders now answers not-found instead of serving that file.
- **Oversized embedded subtitles no longer fill the disk** — extracting an embedded subtitle track now stops once its output passes 32 MiB, and all of a file's tracks together stop past 128 MiB. The partial output is thrown away and that subtitle is reported as failed instead of being cached.
- **Plugin sign-in redirects only go to trusted origins** — a plugin redirect sign-in now sends the identity provider a callback built by the server on a trusted origin (the public URL, a listed origin or host name, or a trusted local address). A caller-supplied redirect target on any other origin is refused instead of being handed to the provider, and finishing the sign-in must present the same redirect target that started it.
- **Cast streams no longer allow credentials** — a cast playlist or segment answered any origin with credentials allowed. It now answers without credentials, so a receiver on another origin can still play through its cast link while the browser sends no sign-in cookies with those requests. Trusted origins on every other route keep credentialed access unchanged.
- **10-bit films play on VAAPI** — a 10-bit HEVC source reached the VAAPI H.264 encoder as 10-bit video, which the encoder refuses (`No usable encoding profile found`, exit code 218), so the film never started. Every surface is now converted to 8-bit before encoding, whether it was decoded on the GPU or in memory. On an AMD RX 7900 XT, six 1080p HEVC films that timed out now start in under a second.
- **A hardware encoder that dies at once falls back to software** — when ffmpeg exited while the playlist request was still waiting for it to be spawned, which is where every first request lands, the request waited the full 30 seconds and answered 408 without trying the software encoder. The wait now notices the exit, starts the software fallback, and reports the failure at once when no fallback is left. A short clip whose ffmpeg finished cleanly before the playlist was noticed is served instead of answering 500.
- **A company's titles load** — `GET /v1/companies/:id/metadata` answered 500 because its rows lacked the new-content fields the response requires; they now carry them like every other title list.
- **The integrity check runs under a debugger** — a server started with an attached debugger passed its inspector settings to the check's child process, which then exited at once; the settings are no longer inherited.
- **A library without an uploaded icon is not an error in the log** — requesting its icon answers 404 as before, but no longer logs an error.
- **Hardware-encoded playback starts on NVENC** — with NVENC the video was decoded into GPU memory and then forced to a pixel format FFmpeg could not convert, so every start failed with exit code 218 and fell back to software encoding about 20 seconds later. NVENC now decodes into system memory, so the first segment is ready at once.
- **Seeking right after playback starts waits for the stream decision** — a seek that arrived before the session had a stream decision was refused with `stream.not_ready` (408). It now waits up to two seconds for the decision and stops early when the session is gone.
- **Trickplay no longer blocks files over decode errors** — a file is marked as a storage problem only when ffmpeg reports an I/O error (input/output error, stale file handle, connection timed out, transport endpoint, no such device); a frame that fails to decode is not counted. A blocked file is retried after one hour instead of one day.
- **Series with unknown seasons skip pointless episode lookups** — when a season only exists as a placeholder, the single-episode provider request is no longer sent.
- **Uploads above 1 MiB no longer hang** — a request body larger than about 1 MiB (a poster, an avatar, a subtitle, a backup or a plugin package) never got an answer; the connection stayed open until the client gave up. The plugin route's body reader ran on every request and left the original body unread. It now reads only plugin routes.
- **Large and damaged images are refused, not a server error** — an uploaded image of more than 12 megapixels failed with a 500 on any server, because the decode ceiling was always at its 12 MP floor instead of following the installed RAM (40 MP from 8 GiB). The ceiling now scales as intended, and a damaged or oversized image answers 400 with the `images.unreadable` code and a translated message.
- **Quieter logs for expected cases** — a missing image, a request the server refuses as the caller's (a title that does not exist, an invalid or duplicate upload, a conflict), a download request while downloads are off, and a directory watcher whose folder disappeared are logged at debug level instead of as errors or warnings; the watcher falls back to polling. The request log still records the 404.
- **Backup list survives a file removed mid-scan** — a backup deleted between the directory read and its stat is skipped instead of failing the list. Retention no longer hashes the backups it keeps, and hashing yields to the event loop between chunks, so a large backup does not stall other requests.
- **S3 backup uploads no longer freeze the server** — the upload, its verification and retention hashed the whole multi-gigabyte backup in one synchronous call, three times per run. The hash is now computed in 8 MiB slices that hand the event loop back between them.
- **Restart failures are logged with the reason** — when `systemctl restart` fails, the exit code and its error output are logged; when `systemctl` cannot be started, the fallback timer still restarts the server.
- **Requests without a Host header no longer fail with a server error** — a plain HTTP/1.0 request with no Host header, as sent by some health probes, is now answered normally instead of returning a 500 error page.
- **Some movie files were missing from scans** — files whose names begin with two dots, files with upper-case extensions, and `.ts` files are now found by library scans.
- **Libraries organised with folder links are now scanned** — files reached through symbolic links inside a library are found, while links pointing outside the library, broken links and duplicates of the same file are skipped.
- **Software updates no longer freeze the server while old files are removed** — the previous release's folders are set aside and deleted in the background, so playback and requests keep answering while the new version is swapped in.
- **ffmpeg operation logs stay bounded when the disk stalls** — a slow or stuck disk no longer lets the log buffer grow without limit for the whole transcode; monitoring waits briefly for the log to catch up, then skips its lines until it does, so ffmpeg itself is never held up by its diagnostic log. The same bound now applies to the server's own log lines waiting for a stalled log file.
- **Cancelled file probes stop at once** — cancelling a scan or a file check used to leave its ffprobe running until the probe timeout, holding a probe slot while queued probes waited. The probe now ends and its slot is freed; a probe shared by several callers ends only when the last caller cancels.
- **Background jobs no longer delay shutdown** — a running job's timeout and takeover timers no longer keep the server process alive on their own, so stopping the server is not held up by a job that is already stopping.
- **S3 backups no longer load the whole database into memory** — uploading a backup to an S3 target and checking the uploaded copy afterwards now stream the bytes in chunks instead of holding the entire file in memory at once, so a large catalog fits on a machine with little RAM.
- **Moving previews works on older installs** — a preview generation that has no `manifest.json`, which is every generation made before manifests existed, is now moved with its frame and sprite counts rebuilt from its stored files, instead of failing with "manifest missing". A generation whose cue track cannot be read still reports `trickplay.migration_manifest_missing`.
- **Removing unused preview folders deletes them** — the delete action of the previews screen only previewed the folders and never removed them. A request that lists the reviewed paths and does not ask for a dry run now deletes them.
- **Versions of one movie in the same folder keep their own previews** — with previews stored beside the videos, every video in a folder shared one `manifest.json`, so only the last one written survived and the other versions could neither be adopted after a database reset nor moved correctly. Each video now has its own `manifest.<path key>.json`. On startup the server gives every existing generation its own manifest, taken from the shared file when it describes that video and rebuilt from the stored files otherwise, so no preview is regenerated. The old `manifest.json` is still read until it is replaced.

### Performance

- **Cache hits are cheaper** — a hit moves its entry in a linked list instead of re-inserting it into a map. Warm cache reads (p50, `bun run benchmark cache-reads`): admin stats 1.11 µs → 0.88 µs, default facets 5.80 µs → 5.69 µs, repeated media-files list body 0.17 µs → 0.16 µs.
- **A watcher-suppression burst stays linear** — once the suppression map was full, every write rescanned all 10,000 entries. The bound is now enforced by dropping the oldest entry per write, while expired entries are pruned every 256 writes. A 20,000-write burst inside one TTL went from **1495 ms → 171 ms** (p50, `bun run benchmark micro`).
- **Vary header merges are memoized** — the same few field combinations repeat on every response, so a merge now reuses its previous result. Micro-benchmark: **410 ns → 110 ns** for `Origin` + `Accept-Encoding, Cookie`, **530 ns → 110 ns** when the header already holds the fields, and **300 ns → 90 ns** when no Vary is set.
- **Discover slates build faster** — the greedy diversity rerank keeps each candidate's closest-selected similarity in place instead of rebuilding a string key for every pair in every round. Slate build over 300 candidates (limit 12): **2.63 ms → 1.42 ms p50** (-46%, `bun run benchmark micro`).
- **Playback suggestions are cached for ten seconds** — the batch and single smart-play reads now use the same short private response cache as the other per-profile reads, and catalog refreshes and progress writes invalidate them. Card-grid batch at 10 concurrent clients: **3034 req/s → 36146 req/s**, p95 **5.8 ms → 0.5 ms** (`bun run benchmark http --scenario playback-suggestions`).
- **Scan path checks skip redundant work** — a path that is already canonical no longer goes through `resolve` and the separator regexes, and a clean path is returned as-is (a native search also skips the segment walk when the path has no dot segment). Checking 10,000 paths against 20 library roots: **2.85 ms → 1.84 ms p50** (−35%), then a further **−8.3%**.
- **Title normalization keeps more results in memory** — the bounded cache holds 10,000 normalized titles instead of 2,048, so a large library stops evicting entries between files. Per-row audit (recognition + fuzzy rank) over 5,000 titles: **22.03 ms → 16.88 ms p50** (−23%, `bun run benchmark ingest`).
- **File-name parsing reuses the provider vocabulary key** — the sorted provider-id list was rebuilt for every parsed file name; it is now compared element-wise and rebuilt only when the vocabulary changes. Per-row audit (recognition + fuzzy rank) over 5,000 titles: **17.27 ms → 12.04 ms p50** (−30%, `bun run benchmark ingest`).
- **Playback session creation stops rescanning the idempotency registry** — the expired-entry sweep ran on every create once the registry held more than a hundred entries; it now runs at most once per 15 seconds. At 50 concurrent clients: create path **6710 → 7793 ops/s**, idempotent replay **4851 → 5287 ops/s** (`bun run benchmark sessions-control`).
- **Requests stop paying for union-branch defaults** — a local Elysia patch (`patches/elysia@1.4.32.patch`) makes it treat only defaults set directly on a field as a reason to clone and walk the whole query object; the `default` TypeBox attaches inside `t.Numeric()`/`t.Boolean()` unions never reached a handler, yet triggered that work on every request. Every constraint check is unchanged. Mixed traffic at 10 concurrent clients: **+29% req/s**, p95 **−24%** (`bun run benchmark http`).
- **Scan and import existence checks read one statement each** — checking whether a file path or an episode already exists now reads only the id it needs instead of the full record with its relations. Statements per check (`bun run benchmark query-count`): file-path existence **2 → 1**, local episode lookup **3 → 1**, episode import **8 → 7**.
- **Subtitle warm-up stops looking up every track's file** — the file path of an embedded track is now read together with the track itself instead of in a separate lookup per track. Walking 120 already-cached tracks (`bun run benchmark query-count`): **241 → 1 statement** (5.56 ms → 0.73 ms).
- **Marking a batch of files watched checks the watchlist once** — the titles a batch touched are read in one batched smart-play read and removed from the watchlist in one statement, instead of three statements per title. A 50-file batch with watchlist auto-removal: **155 → 7 statements** (15.09 ms → 4.30 ms).
- **Provider syncs no longer read back the rows they just wrote** — genres, keywords, companies and collections reuse the rows returned by their own upsert. Statements per sync: genre **5 → 4** (1.57 ms → 1.44 ms), collection **6 → 5** (1.05 ms → 0.86 ms).
- **Metadata saves skip a second read of the edited row** — the dashboard counters now come from the update itself, and raising the missing-translation flag is one conditional update that only counts a title it actually flips. Statements per operation: title edit **5 → 4**, provider rematch **20 → 19**, flagging a missing translation **3 → 2**.
- **API-key requests stop re-reading the account** — the key lookup already returns the owner's record, so a request served from the short authentication cache runs **1 → 0 statements** (0.12 ms → 0.03 ms).
- **A terminal playback event is recorded in one statement** — the session's unique index decides inside the insert instead of a read followed by an insert. **4 → 3 statements** per terminal progress write.
- **Preparing a download holds the write lock for less time** — the artifact manifest and the source file check happen before the download is queued; the artifact file check itself stays under the lock, as the delete path requires. Reusing a finished artifact takes one fewer statement: **17 → 16**.
- **Downloads, operations and notification retention read an index instead of sorting** — the global downloads page and the worker-operations list no longer sort their whole table per page, the retention prune seeks on `created_at`, and the worker reference lookup seeks its predicates in one composite index. Indexes that only repeated a primary key or a longer composite were dropped. The query-plan audit reports the same accepted exceptions before and after (7 of 99), with no new ones.
- **Narrow reads stop fetching whole rows** — download queueing, history sync and the profile rating guard now read only the media-file columns they use, with the library check riding the same statement. Statements per operation: download source **2 → 1**, download prepare **16 → 15** (shared reuse) and **20 → 19** (fresh), rating-guard lookup **2 → 1**, history sync **3 → 2**.
- **The title details view loads in one bundle** — seasons, episodes, media files, playback progress and the watched flag now come from a single statement instead of five separate reads. A series details request drops from **8 → 4 statements**.
- **Explicit-field catalog pages reuse prepared relation statements** — the ten relation queries of a page are prepared once per projection shape instead of being rebuilt for every page. A 24-row page with all relation fields: p50 **0.37 ms → 0.30 ms**; the statement count is unchanged.
- **Facet counts share one scan** — metadata-only facet values are counted in one grouped pass per filter set instead of one scan per facet: a seven-facet request runs **7 → 1 statements** (10.74 ms → 7.28 ms on 5,000 titles), and catalog filter options run **12 → 10** (12.22 ms → 7.58 ms).
- **Plugin storage writes reuse their byte total** — checking a plugin's storage quota no longer rescans all of its entries and blobs, and an update reads its current value once. A quota-checked write runs **4 → 2 statements**, an update **5 → 2**.
- **Blocked worker candidates are cancelled in one pass** — a claim pass now cancels all blocked roots with one bulk update and one cascade instead of one cancelled job at a time. A claim over six blocked roots with dependent chains: **56 → 16 SQL statements** (4.21 ms → ~2.5–2.7 ms).
- **Queuing a season starts waiting downloads once** — a season or smart-download window now promotes the profile's queue at the end instead of after every episode: a 10-episode season queue runs **193 → 175 SQL statements** (−9.3%) and 12.24 ms → 9.71 ms (−20.7%).
- **A metadata refresh writes only what changed** — a refresh whose provider data matches the stored title now reads one row and writes nothing, and a refresh that changes only the overview no longer rewrites the title and its search indexes. A popularity that moved by less than 1% is kept. Provider values unchanged (`bun run benchmark db-audit`, 50,000 titles): **0.19 ms → 0.05 ms** p50 and **2,118 B → 0 B** of write-ahead log per refresh; overview changed: **0.22 ms → 0.13 ms**.
- **Derived title columns are rewritten only when they change** — adding a later file to a title, or re-checking its runtime, no longer rewrites the row when the stored runtime or latest-file stamp is already right. Per call: runtime **16.7 µs → 11.5 µs** and **2,060 B → 0 B** of log; latest-file stamp **17.0 µs → 9.1 µs** and **2,064 B → 0 B**.
- **Catalog filter options and facets stop freezing the server** — their separate scans now run one after another with the event loop handed back between them, so a request waits for one scan instead of all of them. Longest freeze at 50,000 titles: filter options **216 ms → 45 ms**, twelve facets **156 ms → 54 ms**; their total time rises by about 10% (217 ms → 238 ms, 157 ms → 173 ms).
- **A scan or a bulk refresh no longer empties the catalog caches for every file** — cached catalog lists are dropped at once for the first change and then at most once every two seconds while changes keep arriving. 500 ingested files: **500 → 1** cache flushes.
- **The subtitle cache sweep reads only the files it finds** — it looks up the ids of the extracted files on disk in batches instead of loading every subtitle row into memory. With 400,000 subtitle rows: longest freeze **103 ms → 12 ms**, extra memory **103 MB → 9 MB**, total **176 ms → 78 ms**.
- **Expired-row cleanups delete in one statement per batch** — sessions, audit entries, notifications, playback events and update history are removed 500 rows at a time without sorting or moving ids through the application, and hand the event loop back between batches. 50,000 expired sessions: longest freeze **81 ms → 10 ms** (total 82 ms → 111 ms).
- **Unused indexes are gone** — the untyped popularity-and-created index on titles, the pressure index on resource metrics, and the value-first indexes on stream codec, language, height and color transfer and on subtitle language were never chosen by any query (the stream probes filter through `LOWER(...)` anchored on the file, which no plain-column index can seek); dropping them makes writes cheaper. The query-plan audit covers the typed popularity page too, which keeps its own index: the planner seeks the type there instead of sorting the whole partition. Accepted exceptions: 8 of 100 queries, no new unaccepted plans.

# v1.5.1

### Features

- **Cast from the web UI** — while casting is on, the web UI may load Google's Cast sender script, and a Cast receiver on any origin can read a cast link's stream. With casting off, the web UI's script policy stays `'self'`.
- **Playlists in the navigation** — the web UI's navigation lists the Playlists page for every profile that may play.

### Fixes

- **Sharper images by default** — the default image quality is now 85 instead of 60, so requests without an explicit quality are no longer re-encoded visibly softer. A quality you set in the admin settings still applies.
- **Smart download plan refusals** — a request for a series' smart download plan while downloads are turned off is still refused, but no longer logs an error for each request.
- **Backup listings checksum each backup once** — concurrent requests that list backups share one checksum per backup file, and a new backup is no longer checksummed again by the listing that follows its creation.
- **Two-factor enforcement and first-run setup ignore e-mail capitalization** — signing in as `Admin@Example.com` no longer skips the required second factor for the account `admin@example.com`, and setting up the first administrator with capitals in the e-mail now makes that account an administrator.
- **Reserved names in the `fields` query are refused** — a `fields` value naming `__proto__`, `constructor` or `prototype` now answers a validation error instead of altering objects shared by the whole server until it restarts.
- **Rate limits count an IPv6 network as one client** — every address of one IPv6 /64 now shares one request budget, so a client can no longer get a fresh budget by changing its address.
- **Rating limits apply to playback, downloads and subtitles** — a profile whose content-rating limit hides a title can no longer play, download or read subtitles of its files by using a file id taken from elsewhere. Such a file is now answered as not found, the same as the lists answer it.
- **Rating limits apply to media file lists, playback details and title search** — a profile whose content-rating limit hides a title no longer sees that title's files in the media file list, can no longer open its file or playback details by id, and no longer finds it in the deprecated global title search.
- **Administrators cannot remove each other at the same moment** — when two administrators demote or delete each other simultaneously, one request is now refused instead of both succeeding and leaving the server without an administrator.
- **Plugin server code is no longer served to anonymous visitors** — a plugin's own server entry file and its installed dependencies are refused by the public plugin UI route; only the plugin's UI files are served.
- **A password reset ends the account's API keys** — resetting a password from the command line or the admin panel now also revokes the integration keys the account created, and closes the sockets they had open.
- **Chunked request bodies are refused on ordinary routes** — a request without a declared length can no longer hold a connection open for minutes on routes that take small JSON bodies. Uploads are unchanged.
- **SFTP backup targets refuse unsafe values** — a username or host that starts with a dash or contains spaces, and any value with a line break or control character, is rejected when the target is saved, so it cannot add options or commands to the `sftp` call.
- **S3 backup target keys are stored encrypted**: the secret access key is no longer kept in clear text in the settings or copied into database backups. Existing keys are encrypted the next time the targets are saved.
- **Open realtime connections are re-checked every minute**: a socket whose session expired, whose account was banned after it connected, or whose API key lapsed is now closed instead of staying connected until it drops.
- **Plugin media analysis can no longer write outside its temporary directories through an unrecognised ffmpeg option**: the final output path is always checked.
- **A restricted profile can no longer be skipped by leaving the profile out of a request**: on an account that has a restricted or PIN-locked profile, catalog, media-file and subtitle reads now require the viewing profile to be named. Subtitle details also follow the profile's rating limit.
- **Metrics honour locked admin profiles**: an administrator acting through a profile whose policy locks switching can no longer read `/metrics`.
- **Each two-factor code works once**: a code that has signed someone in is refused when it is submitted again within its validity window.
- **Audit history keeps at least 30 days**: shortening the retention setting below that no longer deletes recent audit entries.
- **Plugin and update archives can no longer plant links outside their extraction folder**: a tar that stacks one symbolic link below another is refused, and an archive with an excessive number of entries (empty files and folders included) is rejected.
- **A plugin repository's access token is sent only to that repository's own host**: a catalog entry pointing its download at a third-party host no longer receives it.
- **The profile PIN lockout keeps counting when the rate limiter is full**: a key that shares the overflow counter no longer reads as unused.
- **Update checksum listings are size-limited** before they are read.
- **The first-run setup token is no longer written to the server log**: the log names the file that holds it.
- **A playback block or stricter rating limit now stops a stream that is already running**: video segments are checked against the profile's restrictions (at most every few seconds), for the signed-in player and for cast receivers alike. Before, only the playlist was checked, so a started stream kept playing.
- **HTTPS-only header behind a TLS proxy**: `Strict-Transport-Security` is now sent when the server runs behind a trusted reverse proxy that terminates HTTPS, not only when the server itself sees HTTPS.
- **SFTP backup verification no longer uses the shared system temp directory**: the downloaded check copy is written inside the private backups folder.
- **Downloaded file names cannot break the download header** — a quote, backslash or line break in a file name is escaped or removed in the `Content-Disposition` header.
- **The database and its backups are readable only by their owner** — the database files, backup files and the backups folder are limited to the account that runs the server, on filesystems that support permissions.
- **Banning or revoking an account ends its playback** — streams the account started, including ones a cast receiver is still playing, now stop when its sessions are revoked, instead of continuing until the stream ends or the cast link expires.
- **Revoking an API key closes its live connections** — a key that is revoked or rotated no longer keeps receiving realtime events through a socket it opened earlier.
- **Read-only API keys cannot control playback over the realtime connection** — a read-only key can still watch events, but a playback command sent through the socket is now refused, as it already was over HTTP.
- **Sidecar files are read only when they are regular files** — a `.nfo` that is a link to a device or a pipe no longer hangs or exhausts memory during a scan, and a `.nfo` that is a link to a file elsewhere is ignored instead of having its title stored.
- **Linked files are not added by a watched change** — a link placed in a library folder that points at a file outside the library is no longer picked up when the folder watcher reports it, matching what a full scan already did.

# v1.5.0

### Features

- **Library order** — administrators can set the order libraries are listed in, so movie and TV-show libraries no longer have to sit in creation order.
- **Cast a playback session to a receiver** — a signed-in client can ask the server for a playlist link for its playback session. A cast receiver opens the link without signing in. Each link expires after four hours and stops working as soon as its session ends. Casting is off until an administrator turns on the casting setting.
- **Find the server on the local network** — the server answers discovery probes from devices on the same network, provided it is reachable there (it is not bound to loopback only). Its reply gives the server name, an instance id, the server and API versions, and the address to connect to, so apps can find it without a typed address. Discovery is on by default. An administrator can switch it off or change the port; either change applies after a restart.
- **Playlists for each profile** — a profile keeps its own playlists, up to 100 playlists of up to 500 titles each. Titles that the profile's rating limit hides are left out of the list. Deleting a playlist keeps its titles in the library.
- **Push notifications to phones** — the app can register its phone to receive push notifications, which show a generic line; the app shows the notification itself once it is opened. Push is off until an administrator turns it on in the notification settings. A phone's registration is removed when a password change, a session revocation or an administrator's action ends any of the account's sessions, and by the daily cleanup when the account has no signed-in session left or the phone has not registered for 90 days. A phone that is still in use registers again when the app starts.
- **Update the server and the web UI together** — an administrator can preview and install both in one step. Both archives are checked before any file is replaced, the web UI goes live first, and the server restarts once. If the install fails, the parts already replaced are put back, and one update history entry covers both.
- **Update status shows whether the web UI matches the server** — the update status reports how the API contract of the installed web UI compares with the server's, and shows `updating` while a combined install replaces both.
- **Startup warning for mismatched web and server contracts** — the server logs a warning at startup when the installed web UI speaks a different API contract than the server. It keeps starting either way.
- **Quick connect keeps its two code kinds apart** — a TV pairing code is accepted only by the authorize step and a voucher only by the redeem step. A refusal names the step that accepts the code.
- **Quick connect returns a link for the pairing code** — starting a TV pairing also returns a link that carries the code and the server's public address, for a QR code on the TV screen.

### Fixes

- **Sign-in from a LAN address over plain HTTP keeps the session.** Browsers now store the session cookie for an `http://` LAN address; HTTPS connections still receive a secure cookie.
- **Invite codes work from another origin.** Browsers on a different origin can send the registration invite header during sign-up.
- **Resume position survives a failed save.** A playback position that failed to save no longer overwrites a newer position reported afterwards.
- **Failed update swap restores the files it moved.** If an update fails while the installed files are being moved aside, the files already moved are put back.
- **One update install at a time.** A second update install started while the first is being prepared is refused.
- **Held notifications are delivered at shutdown.** Notifications held for a digest or for quiet hours are delivered when the server stops instead of being dropped.
- **A failed playback start is retried, not replayed.** A retry that reused the idempotency key of a failed playback start used to get the same failure back for a minute. The retry now starts playback again.
- **A full stream limit answers with a conflict.** A playback start refused because the concurrent stream limit or the software transcode limit is reached now answers 409 instead of 429, so clients retry it once a stream ends. The error code is unchanged.
- **Changing a password ends the other sessions' open connections and cached sign-in at once.** Their connections stayed open after the change, and their cached sign-in could still be accepted for a few seconds. Both now end with the password change.

# v1.4.0

### Features

- **Library images** — each library can have an image. Administrators upload, replace or remove it, and clients fall back to the library's initials when there is none.
- **Restore user data after a database reset** — an admin command adopts ratings, watchlist, viewing history, progress and preferences from a verified backup, using explicit owner mappings. A dry run shows the plan and any conflicts first.
- **Preview-first maintenance** — settings import and reset, database restore, and update install or rollback show a plan and require a confirmation tied to that plan. Progress is shown live, and a restore's audit entry survives the database swap.
- **Per-library policies** — downloads, metadata refresh, artwork, recognition, scanner rules and NFO lookup can be set per library or per path. "Inherit" is the default.
- **Two-factor enforcement and registration modes** — two-factor enforcement can target administrators or all accounts, with an enrollment grace period. Registration can be open, invite-only or limited to email domains.
- **Operational settings** — worker retries, backoff and grace periods, streaming timeouts, playback thresholds, and notification timing and delivery are administrator settings with safe bounds.
- **Offline copies and artwork survive a fresh database** — downloads, uploaded subtitles and images are matched by source path or owner, so they can be adopted back instead of downloaded again. Each has a dry-run command and an orphan report.
- **Preview-first administration** — image-cache purges, cancelling all workers, bulk session revocation, live-stream termination and plugin uninstall support dry runs with per-item results. Uninstalling a plugin requires typing its id.
- **Trickplay survives a fresh database** — previews already on disk are reused when the same libraries are imported again. Previews can be stored centrally or beside the videos, set globally or per library, and generation can be turned off per library. An admin command moves existing previews between the two locations and reports orphans.
- **Extracted subtitle cache survives a fresh database** — WebVTT renditions of embedded subtitle tracks are reused after a re-import instead of being extracted again. They can be stored centrally or beside the videos.
- **Generated-file maintenance panel** — administrators see where previews are stored, preview and apply a move between storage locations, and review or remove orphaned preview folders.
- **Trickplay tuning** — the memory threshold, per-file cooldown, FFmpeg timeouts and concurrency multipliers are administrator settings with safe bounds.
- **Schema-only plugin slots** — slot contributions in `ui.json` accept an inline schema or a schema reference, like pages and dialogs. Dashboard sections can be filled without a custom element bundle.
- **Plugin permission consent** — plugins using manifest v2 stay disabled until an administrator approves the permissions they request. Changing a declared permission, host, quota, route, provider or CSP source requires a new approval. Approvals and revocations are written to the audit log. Plugins without a v2 manifest load as before.
- **Plugin contribution view** — the plugin page compares the routes, events, jobs, operations, providers and services a plugin declares with what it registers at runtime, and shows live storage and HTTP quota use.
- **Plugin search interception** — plugins can rewrite a search query before the core search runs, or reorder and replace its results. Invalid queries and results are refused with stable codes.
- **Stable codes for background and plugin failures** — scans, metadata refresh, downloads, trickplay, image work, plugin routes and timed-out jobs report specific codes with safe parameters, so clients can translate them.
- **Profile policies** — administrators create named policies from rules defined in code: allowed content ratings (any rating system), visibility of unrated titles, and blocks for playback, downloads, profile creation and profile switching. Each profile uses one policy or none. Kids, Teens, Browse only and No downloads are templates, and Kids and Teens are created on first start. This replaces the fixed "Kids" flag.
- **Restricted profiles cannot lift their own limits** — a profile under a policy can change only its own name and avatar. It cannot change PINs or policies, or delete profiles. Switching out of a switch-locked profile requires the PIN of the target profile unless the target uses the same policy. The lock is held by the server session, and an administrator account under a policy loses admin access while that profile is active.
- **Plugins can add profile policy rules** — plugins with the `profilePolicy` capability define rules under their own namespace. The rules appear in the policy editor and are hidden while the plugin is disabled.
- **Universal search** — one ranked, paginated search covers titles, people, collections, genres, keywords and companies, with type filters and field projection. Exact and prefix title matches come first. The older global search still works but is deprecated. Episodes are reached through their series.
- **Database backup manifests** — new backups carry a checksum, size, creation time, server version and migration tags. Administrators see each backup as valid, legacy or invalid, and a restore refuses a backup whose manifest no longer matches.
- **Titles record whether they have a poster** — adding or replacing artwork keeps the flag current, so poster-only lists need no extra artwork lookups.
- **Logo artwork** — providers can offer logos. Logos can be selected, uploaded and exposed next to posters and backdrops. Clear-logo and banner files are not supported.
- **Bootstrap endpoint** — one unauthenticated request returns the server and contract version, setup state, the signed-in session with its permissions and navigation, and the effective profile preferences.
- **Server-owned role permissions** — the server states which permissions each role holds, so clients no longer decide what an account may see.
- **Comparable title rating** — the best-voted provider rating is normalized to a 10-point scale and kept current, so rating filters and sorts read one value.
- **Catalog filters and sorts** — titles can be narrowed by text, decade, release or added date, poster and file availability, watchlist membership, country, status, genre (any or all, or excluded genres), rating, runtime and last-watched window. They can be sorted by rating, runtime and added date. Profile filters always use the signed-in profile.
- **Catalog facets** — facet counts for genre, decade, library, watched state, rating, poster, resolution, audio language and subtitle language. Each facet ignores its own filter, so the other choices stay visible. The `unwatchedFirst` sort puts unwatched titles first.
- **Merge and split titles** — administrators can preview and merge duplicate titles, keeping files, ratings, history and external ids, or split a title by library or folder. Both preview their counts and conflicts before anything is written.
- **Library grouping and folder order** — catalog lists can be grouped by decade or genre, with counts per group, or ordered by library folder before the chosen sort.
- **Diagnostic bundle** — administrators can download a zip with build and environment details, hardware and resource state, FFmpeg capabilities, active stream and job counts, a log tail and recent errors. Secrets and home paths are replaced. The database and media files are never included.
- **Discover updates in the background** — recommendations are rebuilt in the background after library changes, so Discover keeps showing the previous results until the update is ready. Image-only changes do not trigger a rebuild.
- **Content rating and user rating value** — titles keep a content rating, and user ratings have a 0–10 value. The value appears on titles, rating lists and playback progress, and can be set through the ratings endpoints, which derive the liked or disliked bucket from fixed boundaries.
- **Upcoming and random discovery** — Discover shows a calendar of upcoming releases and a random movie, show or episode, with type and library filters.
- **Batch watch status** — for up to 500 titles at once, shows whether the active profile has watched, started or not started each one, and how far a started title has progressed. A series counts as watched only when every episode is watched.
- **Media file filters** — file lists support free-text search, default and availability flags, size, duration, bitrate and date ranges, container, resolution, HDR type, video and audio codecs, and audio and subtitle languages. They can be sorted by duration, bitrate and resolution.
- **Projected media-file track counts** — media-file lists can request `fields=audioStreamCount,subtitleCount` to get the audio and subtitle totals without loading the stream rows. The admin list's 50-row page drops from **93,641 → 5,641 B** and a 500-row page from **936,891 → 56,891 B** (−94%), with the same number of statements.
- **Plugin manifest v2** — manifests can declare an API version, isolation, permission requests with reasons, outbound hosts, quotas, a checksum and a signature. Invalid declarations are refused when a package is checked, installed or loaded.
- **Watchlist sorting** — the watchlist can be sorted by title, year or release date, as well as by the date it was added.
- **Smart-play suggestions with details** — next-episode suggestions include the season, episode number, episode title, series title and year. Movie suggestions include the title and year.
- **Plugins can authorize and end playback** — plugins that declare `playbackAuthorize` can refuse a session before it starts or end a running one. They can also observe pause, resume and completion. Download and subtitle access checks have their own resource kinds.
- **Backup health alerts** — each backup is checked with SQLite's quick check and its manifest. Administrators are notified once per failure window. A backup with no verified success for twice its schedule raises a stale alert, and the metrics endpoint reports the last run and the last verified success.
- **Upload size limit** — images and database backups accept up to 50 MiB. Larger uploads get a stable validation error.
- **Orphan metadata purge in the background** — the purge runs as an operation with progress and cancellation.
- **Resumable library deletion** — deleting a library continues after a restart.
- **Retention for notifications and update history** — configurable in days. `0` keeps everything; the default is 180.
- **Storage health protection** — degraded storage fails fast with `storage.unavailable` and is probed for recovery. Its state appears in diagnostics.
- **Non-blocking administration** — backup verification runs in a child process, log bundles are zipped off the main thread, and a restore can be aborted before the database is swapped.
- **All-time insights** — `range=all` covers the whole history. It reports no previous period when none applies, and the chart is capped at 30 days.
- **Cursor pagination for deep catalog pages** — deeper pages use cursors. Offsets above 10,000 are refused.
- **Unknown-worker cleanup** — pending jobs of a worker that is no longer registered are closed after a 30-second grace period.

#### Query, pagination & filters

- **Unified list queries** — list endpoints share one page format with `hasMore`, and the same pagination, field projection, sorting, search and facet parameters. Admin lists accept typed query options.
- **Server-driven filter options** — catalog lists expose their available filter values and counts. The options refresh when libraries change.
- **Standard error format** — error responses follow RFC 9457 and include `type`, `title`, `status`, `detail` and `instance`, with validation pointers for invalid input.

#### Catalog, facets & playback

- **Chapters on media files** — chapters found during ingest are stored and shown on files and in playback.
- **Playback event retention** — a session that ends writes one stop or completion event. Older events are pruned on a schedule.
- **Per-segment playback rules** — intro, recap and credits segments can be set to auto-skip, ask or never.
- **Quality profiles and downgrade reasons** — playback chooses a LAN or WAN quality profile and reports when a bitrate cap forces a lower quality.
- **Specials and Next Up rules** — a profile can keep specials apart (in season zero or hidden), exclude series from Next Up, limit how far back Next Up looks, or mark a series as being rewatched.
- **Per-series episode order** — a series can be ordered by air date, DVD numbering, absolute numbering or a manual list. The order applies to episode lists, Continue Watching and up-next suggestions.
- **Audio language modes** — a profile can keep its own language, always use the file's original track, or pin a language per title. Pinning is the default. An explicit choice for one session still wins.
- **Audio-description and subtitle flags** — tracks report whether they are audio description or subtitles, so clients can label them without guessing from the codec.
- **Video color range** — each video stream reports its color range, including in playback diagnostics.
- **Subtitle delay** — a delay can be saved for one media file or for a whole series, and it is applied to new sessions.
- **Up-next queue and neighbours** — playback exposes the up-next queue, the session's position in it, the previous and next episode, and a series progress summary.
- **Live quality and track switching** — playback quality and audio or subtitle tracks can change during a session without restarting it.

#### Watchlist & history

- **Server-side watchlist and history** — the watchlist and watched history are filtered and sorted on the server instead of in the client.
- **Title viewing history** — a title's history lists its viewing days and play count. Administrators can add or remove a viewing with its date.
- **Watch history export** — the active profile's history can be downloaded as CSV or JSON, with optional date bounds.
- **Continue Watching sorting and pins** — Continue Watching can be sorted by last played, title or added date. Titles can be pinned to the top, and paused rows can be shown with their dismissal time.

#### Plugins, admin & operations

- **Prometheus metrics** — process, stream, queue, catalog and backup metrics are available to administrators or through a configured bearer token.
- **Pre-major readiness checklist** — a read-only report of backups, active streams and recorded viewing days, shown before a major version change.
- **Worker failure details** — worker operations show the failing job's stable code and a short description of the failure.
- **Announcement banner** — administrators can configure a dismissible announcement with a link, including relative links.
- **Restore preview and path remapping** — a backup can be previewed before it is restored, and library paths can be remapped during the restore.
- **Orphan sidecar management** — orphaned NFO, subtitle and artwork files can be listed, exported, moved into a library folder or deleted. Moves stay inside the active library roots.
- **Sidecar rebuild and save** — NFO documents can be rebuilt for a library or selected titles, or saved for one title. Options include a dry run, `.bak` backups and a no-overwrite mode.
- **Incremental scans and scan summaries** — incremental scans report analyzed, changed, skipped and failed files. Scan phases and counters are saved.
- **Per-library scan deadline** — a library can limit how long a scan may spend discovering and queuing files. When the limit is reached, the scan stops cleanly as `timed_out`, and the next scan resumes without duplicates.
- **New-title and new-episode badges** — catalog rows show whether a title is new or a series has gained an episode. The window is set by `catalog.newContentWindowDays` (default 14, `0` disables it). Movies are always reported as new titles.
- **Metadata and media write capabilities** — plugins with `metadataWrite` or `mediaWrite` can update titles, ratings, tags and watch state, and move, rename or delete media files. Host consent and audit context apply.
- **Plugin authentication providers** — plugins can register sign-in providers. A successful provider response is mapped to an existing user by email or stored external id, with a rate limit per provider. Accounts with two-factor authentication must use their password and a code.
- **Offsite backup targets** — backups can be replicated to configured targets. Stored secrets are never returned.
- **Replayable realtime events** — every event carries a version, a sequence number and a timestamp. A reconnecting client requests the events it missed and receives them once and in order. If the gap cannot be recovered, the client is told to refresh. Access is checked again for each replayed event.
- **Server-owned action decisions** — catalog and admin responses state, for each object, whether the viewer may perform an action and why not.
- **One review queue** — files that could not be imported, suspect metadata matches and FFmpeg decode errors share one queue, filterable by source. The audit and decode checks update it: a fixed file leaves the queue, and an ignored finding stays ignored. The scan-findings, check-errors and media-audit endpoints are removed.
- **Remote-access diagnostics** — remote-access checks return stable codes, along with generated Caddy, nginx and environment proxy snippets.
- **Plugin outbound hosts are enforced** — every HTTP call a plugin makes must match a host it declared, in addition to the server-wide allowlist.
- **Plugins can import every SDK subpath** — the plugin runtime resolves the same subpaths as the installed SDK.
- **Plugin providers in filename and NFO matching** — provider tags in filenames and typed NFO unique ids work for any provider. A plugin provider id can match existing metadata or name an offline import.
- **Plugin quotas** — storage and HTTP request quotas are enforced at the capability boundary, and a call above a quota fails with a stable code. CPU and memory limits are validated in the manifest but not enforced.
- **Plugin contributions checked at load** — every declared route, event, job, operation, service and observable provider must be registered, and nothing undeclared may be registered. Otherwise the plugin fails to load.

#### Downloads

- **Automatic download cleanup** — watched downloads can be deleted after a delay, with a preview of what will be removed. Pinned downloads are kept.
- **Smart series downloads** — the server queues the first unwatched episodes of a series, in order, with progress reporting.
- **Paged and bulk download jobs** — download lists are paged and filterable. Jobs can be cancelled, deleted or retried in bulk.

#### Notifications

- **Categories, quiet hours and digests** — profiles can choose notification categories, quiet hours and delivery limits. Bulk events are combined into digest notifications instead of being sent one by one.

### Fixes

#### Playback & streaming

- **Seeking no longer serves stale video segments** — segment URLs change with each playlist revision, so the player cannot replay bytes from before the seek.
- **Sessions that start mid-segment serve their first segment** — a session started off the segment grid no longer gets `stream.segment_obsolete` for the first segment FFmpeg writes.
- **Transcodes play the selected video track** — files with several video streams play the track the playback decision chose, not always the first one.
- **Hardware-encoding fallbacks respect the software limit** — concurrent fallbacks reserve capacity like any other software stream.
- **Tone-mapping diagnostics are accurate** — tone-mapping is reported only when FFmpeg actually applies an HDR-to-SDR filter.
- **Streams starting during the reservation sweep are kept** — a stream that starts while stale reservations are swept is no longer ended as stale.
- **Retried playback requests do not replay expired results** — once the retry window has passed, a retry starts a new session.
- **Cancelling playback stops FFmpeg** — cancelled playback and trickplay requests stop the underlying FFmpeg work, and subtitle extraction honours the caller's cancellation.
- **Released sessions are cleaned up promptly** — a replaced session is released right away and never after shutdown.
- **Resume never starts in the end credits** — a saved position at or past the completion threshold counts as finished, so playback restarts and the next episode is shown.
- **Profile switches show their own progress** — profile-scoped responses are keyed by the resolved profile, so switching profiles never shows the previous profile's positions.
- **A series' saved languages win over the profile default** — a language chosen for a title carries to its next episodes, and clearing the choice restores the profile language.
- **Long playback keeps its session** — an active session is extended every hour, so a long viewing cannot expire mid-play.
- **Intentional stream stops are not logged as warnings.**
- **Marking a whole season watched no longer suggests an episode from it** — when a batch writes several progress rows at once, they share a timestamp; the last episode in order now breaks the tie, so the next suggestion skips to the first unwatched episode instead of repeating one that was just marked watched.

#### Libraries, scanning & metadata

- **Four-digit seasons are recognized** — a name such as `S1000E01` is read as season 1000, episode 1.
- **Episode ranges ignore technical tags** — a file such as `Show.S01E01.10bit.mkv` or `S01E01.5.1` imports as one episode. Only a hyphen or `E`-prefixed tail (`-E02`, `-02`, `.E02`) marks a range.
- **Double-episode files import both episodes** — `S01E01E02` creates episodes 1 and 2.
- **Season folders with separators are recognized** — `Season.3`, `Season_3` and `Season-3` place their files in the show's season.
- **Offline rebuilds import every episode of a range file** — `S01E01-E03` creates episodes 1 to 3, as a normal scan does.
- **Offline rebuilds skip duplicates and ignored files** — a folder with both Kodi and ReelVault NFOs produces one title, and samples, hidden backups and temporary files are skipped.
- **One rejected sidecar no longer fails an offline rebuild** — a document over the 2 MB limit is skipped, and the other titles still import.
- **UTF-16 and Windows-1252 subtitles are served** — they are decoded from their byte-order mark or code page and served as UTF-8.
- **A subtitle named `hi` alone is Hindi** — `Show.hi.srt` imports as Hindi, while `Show.en.hi.srt` still marks the English track as hearing-impaired.
- **Full and changed-path scans agree on existing files** — both use the same diff.
- **Removal checks stop once storage is unavailable** — after one file cannot be checked, the scan stops probing the rest, so a dead mount costs one timeout instead of one per file.
- **Library rename works while a disk is unmounted** — unchanged roots are not checked on update, so an offline mount does not block renaming the library. New or changed roots are still checked.
- **Merged duplicate titles keep every provider link** — when two rows merge during ingest, the surviving title keeps the other row's provider links, external ids and provider ratings.
- **Mixed-case NFO sidecars are found on Windows and macOS** — the directory cache folds names on those systems and keeps exact matching on Linux.
- **Case-insensitive NFO lookup opens the file that exists** — with the setting on, `MOVIE.NFO` or `SHOW.NFO` is read on case-sensitive filesystems.
- **A deleted image does not reappear** — a read that races the delete no longer re-caches the removed row.
- **Optimized images are rebuilt after a cache purge** — a purged copy is no longer served as a broken poster.
- **The auto artifact budget uses the new directory's volume** — the first artifact in a directory that does not exist yet is checked against that volume's budget.
- **Subtitle downloads reject files that are not subtitles** — the content type comes from the file bytes, so HTML and mislabelled files are refused.
- **Similar titles for an unknown id return 404** — the endpoint matches the other title endpoints.

#### Downloads

- **Profiles share one finished download** — two profiles requesting the same title and quality reuse one file. A second running download is refused with `downloads.in_progress`, and removing one profile's download keeps the file for profiles that still list it.
- **Missing or foreign download jobs return `null`** — polling another profile's job or a deleted one answers `200` with JSON `null`.
- **Cancelling a finished download returns `409`** — the refusal is a state conflict, so it matches the documented response and carries the `completed_download_cancel` code.

#### Plugins & integrations

- **Plugin jobs cannot exceed the retry cap** — a plugin job's attempts are capped at the limit used when the job was registered, and a retry count or backoff that is not a finite number is refused.
- **Batch plugin jobs report their own operation** — each handle from `jobs.enqueueMany` names the operation stored for that item.
- **Plugin history reads follow the request's profile** — history is available only while handling a plugin HTTP route, and only for that request's profile.
- **Plugins that need a newer server do not load** — the `minServerVersion` floor is checked on every load, and a refused plugin reports `plugin.server_too_old`.
- **A plugin UI directory is not served as a file** — requesting a directory under a plugin's UI root falls back to its entry page or returns 404.
- **A plugin result that references itself no longer overflows the stack** — hook, operation and metadata candidates are frozen once per object, so a cyclic replacement is processed instead of failing the core call.

#### Workers & background operations

- **Clearing every worker trigger stays cleared** — removing all triggers persists an explicit empty schedule, which holds after a restart. A worker that only has telemetry keeps its default triggers.
- **Watchdog restarts stay within the pool cap** — jobs claimed by a superseded poll are returned to the queue, so running jobs never exceed the global limit.
- **Resumed operations keep their task order** — a dependent task runs after its prerequisite, even when the operation was cancelled and resumed.
- **A failed startup trigger is retried** — when a worker's startup run cannot be queued at boot, the scheduler retries it on its next pass.
- **Stale progress does not reach the operation** — a run that lost its claim can no longer move its job's or the operation's progress backwards.
- **Timed-out jobs cannot start twice** — a job whose handler times out stays out of recovery until its failure is recorded, so it is never claimed again in parallel.
- **Scheduled runs that lose a dedupe race leave no empty operation** — the operation created for the run is removed when the job attaches to an already queued run.
- **Worker history retention is honoured** — daily and weekly cleanup use the configured retention instead of a fixed seven days.
- **Daily and weekly triggers reject invalid times** — values such as `24:00` or `12:60` are refused with `worker.schedule_time_invalid` instead of firing at a normalized time.
- **Scheduled media audit skips an unchanged catalog** — the audit checks whether any media file changed since the last run and queues nothing when none did. When files changed, one bounded job rechecks only those rows.

#### Accounts, sessions & security

- **Banned accounts lose access immediately** — a still-valid session cookie no longer keeps a banned user signed in.
- **Banning, unbanning or changing a role ends existing sessions** — old cookies and open sockets no longer keep the previous permissions.
- **Revoked sessions stop working on the next request** — revoking a session clears its cached verification, and a lookup that was in flight cannot store the old result afterwards.
- **Clients are told when their session is revoked** — every revocation notifies the affected sockets before closing them, so open pages clear their cached session.
- **Realtime connections check their origin** — cross-site WebSocket handshakes are refused. Native apps and configured origins still connect.
- **API keys with a foreign `Origin` are refused** — server-to-server callers that send no `Origin` keep working.
- **Error responses carry the security headers** — 400, 404 and 500 responses include the content-security, frame, referrer, permissions and HSTS headers.
- **Rate-limit buckets cannot be pushed out by invalid parameters** — unbounded identifiers share one bucket, and live login and two-factor counters are kept when the limiter is full.
- **Log and backup files cannot be reached through symlinks** — the resolved real path is checked before any read or delete.
- **Profile administration follows the same field rules** — profiles created or renamed by an administrator refuse over-long names and avatar URLs that are neither web addresses nor local images.
- **Profile audit entries no longer contain the PIN hash** — the audit records `hasPin` instead.
- **Preference changes made at the same time no longer overwrite each other** — concurrent changes to different per-profile preferences all persist.
- **Titles with progress on several files notify each viewer once** — the viewer lookup returns one row per profile.

#### API & HTTP

- **Large compressed responses keep their status and body** — a `201` or `202` response above the compression threshold keeps the status the handler chose.
- **Concurrent requests share a response only when they can read the same one** — requests with different encoding, validator or range headers run separately.
- **Creating a library, title, profile, rating or subtitle returns `201 Created`** — these endpoints now return the status their contract declares.
- **Rebuilt responses keep every `Vary` field** — a shared cache cannot replay a response with the wrong CORS origin.
- **Public cached responses are served to anonymous callers** — a repeat request is answered from the cache, while a revoked or expired credential still reaches the auth check.
- **The OpenAPI document cannot be cached empty** — a request made while routes are still registering is no longer memoized as `{}`.
- **A deleted web asset no longer answers with a broken body** — after a web build is replaced, a removed asset gets the app shell or a clean 404.
- **Encoding negotiation honours explicit refusals** — `gzip;q=0` is not overridden by `*`, and HLS playlists stay compressible.
- **Conditional requests compare weak validators in both directions** — `If-None-Match` takes precedence over `If-Modified-Since`, as RFC 9110 requires.
- **`/health` reports the real API contract version** — clients can detect a contract mismatch.

#### Database & operations

- **`db:check` works before the first migration** — an empty database passes the integrity check instead of failing on missing tables.
- **A database from a newer server is not migrated over** — startup and `db:migrate` refuse schemas with unknown migration tags, with `database.schema_newer`.
- **Pending migrations start from a backup** — a snapshot with its manifest is written before schema changes are applied. A failed snapshot stops the migration.
- **Boot uses the backup, transcode and cache folders from the settings** — the migration snapshot and startup cleanup use the stored paths.
- **Shutdown lets every stop step run** — the global deadline is derived from the step budgets and the final log flush, so FFmpeg, plugins and the database can close before the last-resort exit.
- **A bare source run stores its data in `./data`** — an unset `ROOT_DIR` no longer resolves to the parent of the repository.
- **Watched-history and audit retention delete old rows in batches** — a large first prune yields between small statements.
- **File probes on logs, backups and subtitles are bounded** — a stalled filesystem can no longer hold a request open indefinitely.

#### Updates & administration

- **Update checks survive GitHub's anonymous limit** — a configured `GITHUB_TOKEN` raises the budget, and a rate-limited check waits for the reset instead of retrying every 15 minutes.
- **A server update does not start without an archive for the platform** — the missing archive is reported before a job or history entry is created.
- **The update page does not report "up to date" after a failed check** — a forced check that GitHub refused is reported as a failure.
- **Refused update installs do not lock an admin out** — the per-window install budget leaves room to retry after the cause is fixed.
- **A trickplay job that runs out of restarts shows as failed** — its last run reads "failed", and administrators are notified once.
- **Missing playback artifacts are not logged as errors** — a client holding the sprite URL of a replaced generation gets a normal 404.

### Performance

- **Movies list pages walk an index** — the movies list uses the `(created_at, id)` index; at 50,000 rows its p50 went **7.14 ms → 0.10 ms** (about 71×).
- **Cold recommendation census avoids two temporary B-trees** — on the 819 MB catalog the cold census p50 went **~525 → 340 ms**, role weights **248 → 165 ms** and credit document frequency **146 → 40 ms**.
- **Keyword and genre pairs are counted in memory** — the keyword×genre pass went **70 → 33 ms**, and the cold census p50 **348 → 293 ms** on the 819 MB catalog.
- **Markers and artifacts read once** — on the populated path they use **2 → 1 statements**.
- **Small hosts keep more headroom** — provider result caches scale to **14 MiB at 2 GB / 56 MiB at 8 GB** (previously 25/100 MB by count only), and the image-variant cache is **24 MiB at 2 GB** instead of a fixed 96 MiB.
- **FTS optimize runs only when it can merge** — the `optimize` statements run only with at least three index segments, so startup and cleanup issue **0** instead of three no-op statements.
- **Admin worker history pages seek** — the `(created_at, id)` index removes the last temporary B-tree from the newest-first job list: raw page SQL **1.19 → 0.014 ms** on a 27k-job catalog.
- **Built web assets ship precompressed** — clients that accept brotli get the Vite sidecar: the main stylesheet goes **292,185 → 30,279 B** and the main script **179,223 → 46,186 B** on the wire, with gzip as the fallback.
- **Faster Discover cold start** — on a 50,000-title catalog with cold caches, Discover serves **6.1 → 8.1 req/s** at c=1, with p50 **165.7 → 124.44 ms** and p95 **172.42 → 130.63 ms**.
- **Similar titles read one trait statement** — the title, existence and shared-trait read is one statement instead of three, and crew rows are filtered in SQL: **1,099 → 108 trait rows**, and the live `/similar` p50 **41.6 → 2.3 ms**.
- **Admin integrity and aggregates stop rescanning** — `database/integrity` caches its quick check for a minute (**~5.2 s cold → 0.7 ms cached**), and artifact stats use a 10 s cache.
- **Request logging encodes one line** — the access logger builds one shared buffer and skips record building below info level. A focused c=10 run showed **+27% health**, **+13% catalog browse**, **+7% movie detail** and **+8% mixed** throughput (indicative; the host was shared).
- **History, notifications and downloads seek their order keys** — watched history pages order `(watched_at, id)`, unread notifications use `(user, read_at, created_at)` and profile downloads use `(profile, created_at, id)`. At 5,000 rows the watched-history page p50 went **0.41 → 0.35–0.39 ms**.
- **Secondary entity sorts walk indexes** — people, episode, season, movie, genre, keyword and company `createdAt`/`updatedAt` sorts carry the `id` tiebreaker in the same composite index, so they no longer need a temporary sort.
- **Scanner lookups use indexes** — the scanner's title and file-path lookups are indexed seeks instead of a type scan and a full table scan. The unaccepted query-plan flags went **3 → 0**.
- **Cheaper backup listings** — manifest verification results are reused, so a listing no longer rechecks every backup file.
- **SQLite uses the host it runs on** — the database uses four sort and index worker threads (two on low-RAM hosts) and maps the file up to an eighth of RAM. On the 819 MB production copy, the one-pass role-weight query went **255 → 158 ms** and cold deep title pages **2.1–3.1 → 0.7–0.8 ms**.
- **Recommendation census survives restarts** — a versioned, dirty-aware snapshot in the cache folder is loaded on the first Discover build: **33 ms instead of a 660 ms cold rebuild**.
- **Six duplicate indexes removed** — six prefix-redundant indexes no longer consume writes or about 16 MB of hot index data. All query plans stayed the same.
- **NFO discovery stops stat-storming a directory** — one cached `readdir` replaces up to 13 stats per video: **209 → 2.4 ms per 1,000 lookups** (89×).
- **No-op image resizes skip the encoder** — a WebP already at or above the requested width is served as-is, saving about 227 ms per request. Very slow cores use WebP effort 2.
- **Small responses compress on the fast path** — `Bun.gzipSync` and `Bun.deflateSync` replace the zlib thread-pool calls for bodies up to 128 KB: an 82 KB gzip went **0.080 → 0.058 ms**.
- **Zstandard responses** — clients that advertise `zstd` receive it: a 61 KB JSON body compresses in **0.139 → 0.020 ms** versus brotli (7×), and is about 57% smaller than gzip.
- **Provider matching scores each candidate once** — a six-variant search makes **420 → 120** scoring calls (21.5 → 13.8 ms), and the Dice comparison no longer clears its hash table per comparison (**28.2 → 8.4 ms** over 40,000 comparisons).
- **Fewer background jobs and probes** — the weekly media audit is one report job instead of **18,415 per-file jobs**, keyframe seeking probes every 8 s instead of 2 s (**~4× fewer ffprobe spawns**), and copy-only streams no longer pass `-threads`.
- **Public probes skip session work** — health, setup-status and capability requests no longer verify a session, and readiness probes reuse a 1 s result instead of pinging the database.
- **One changed file no longer rescans its library** — a watcher event refreshes only the reported paths: **13,396 stats and 13,396 ffprobe spawns → about 3 stats, one path query and one job** (more than 99.9% fewer operations).
- **Sidecar reads scale with directories, not episodes** — one cached `readdir` per directory replaces **500 → 1** listings in a season test, and series and season NFOs are parsed **12 → 1** time.
- **Trickplay extracts five frames per FFmpeg process** — the existing catalog drops from **1,914,878 frame spawns to about 383k** (5×).
- **Unchanged media files skip the technical refresh** — a full refresh of an unchanged library performs **18,415 stats and 0 ffprobe spawns**, instead of 18,415 of each.
- **Embedded subtitle tracks extract in one pass** — a three-track file goes from **3 → 1** FFmpeg spawn.
- **Direct streams stop paying transcode costs** — `-stats` and per-line progress work are omitted for copy-only remuxes, and playlist cushion polls drop **20 → 8**.
- **Image replacement writes 5 statements instead of 7–8** — a full refresh of 204k images avoids roughly 30–40% of its statements.
- **Keyword and series-progress batches** — a 30-tag replace goes from **61 → 3–4** statements, and moving 200 episodes of progress goes from **400 → 2** chunked updates.
- **Cache budgets follow installed RAM** — the seven largest caches drop from **~939 MB to ~80 MiB on a 2 GB host**, and the aggregate worst case from **~1.22 GB to ~158 MiB**. Caches that drive the hit rate keep their size.
- **Cold preference reads are coalesced** — three concurrent preference reads issue **3 → 1** SELECT, and the smart-play batch goes from **4 → 2** statements.
- **Boot and maintenance stop rewriting unchanged data** — the three denormalized backfills issue **3 → 0** UPDATEs on a clean boot.
- **Collections, settings and OpenAPI** — collection pages get their total from the page statement (**4 → 3 cold statements**), and the 936 KB OpenAPI document is served from one serialization: **8–10.8 ms → 0.49 ms** warm.
- **Title and sort-title deep pages seek** — both sorts use keyset cursors with a row-value index seek; `findPage` page 205 went **0.78 → 0.41 ms** in-process, and the cold audit measured **52 → 8.6 ms** at the same depth.
- **Playback progress writes drop to two per minute** — 10 s heartbeats coalesce into one write per 30 s per session, while pause, seek, completion, session end and shutdown still flush immediately: **600 → 200 writes/min at 100 streams**.
- **Offline catalog rebuild is one transaction** — about **46,000 single-row writes** became one transaction, and the per-episode existence lookup is an in-memory set (**~12,800 → 0 SELECTs** on the production catalog).
- **Administrator notifications fan out in one pass** — five administrators receive one notification with **5 → 1 INSERT** and **5 → 1 response-cache flush**.
- **Worker completions and claims batch by operation** — a 100-job drain opens **100 → 4 terminal transactions**, and a 100-job poll claims every row with **101 → 2 UPDATE statements**.
- **First scans write shared sidecar artwork once** — a 100-episode season issues **400 → 103 artwork attempts** and **800 → 206 file stats**.
- **Unchanged FFmpeg binaries keep their probe cache** — a capability refresh clears cached probes only when the version, encoders, hardware accelerators, filters or effective accelerator changed.
- **Mixed HTTP throughput rises 18%** — from the first benchmark wave to 1.4.0 at concurrency 10: **10,615 → 12,555 req/s** on mixed traffic and **15,479 → 18,046 req/s** on Discover.
- **Materialized metadata counters** — the admin metadata read drops from **4.1 ms → 0.011 ms** at 50,000 titles. A metadata write adds about 0.05 ms.
- **Discover stops rebuilding on the request path** — at 50,000 titles without cache, p50 at c=1 is **4.62 ms** and c=10 throughput is **194 req/s**. A warm request takes **0.10 ms** (16,863 req/s) and runs no statements.
- **Deep offset pages fail fast above the ceiling** — a rejected offset returns 400 in **1.35 ms**.
- **Cleanup and storage probes stay bounded** — artifact cleanup deletes in bounded pages instead of building one large plan, and degraded storage roots fail fast instead of piling up threadpool work.

### Additional measurements

- **Chunked artifact cleanup** — deleting 10,000 artifact keys across 20 pages of 500 takes **84.2 ms**, with peak RSS **86.3 MiB** that stays flat across pages.
- **Memory under load** — peak RSS is **628.8–871.0 MB** across the read and write phases, with end RSS below peak and no growth over the completed task. The leak-trend task did not run, so no leak result was recorded.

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

# v1.3.8

### Fixes

- **Episodes resume where you stopped.** Opening an episode started it from the beginning instead of the saved position.
- **Starting the player no longer erases saved progress.** A heartbeat sent before the player reached the saved position could reset it to zero.
- **A show stays in Continue Watching after moving to the next episode.** It disappeared until the new episode had been watched for a few minutes.
- **Resuming from another version of a file no longer jumps to the end.** A position saved on a version of a different length is no longer applied to the file being opened.

# v1.3.7

### Fixes

- **The resources page no longer freezes the server.** Its history query re-ran a window function for every row and returned the whole day of samples instead of the requested point budget, blocking the event loop for tens of seconds.
- **Server updates no longer hang after a successful install.** When a systemd unit was installed but systemd did not start the running process, the restart request never reached it and the update stayed on the database backup step until the server was reset.
- **Database maintenance no longer waits forever on a stuck child process.** A backup or integrity check now has a deadline even when the process cannot be killed.

# v1.3.6

### Fixes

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

# v1.3.5

### Fixes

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

# v1.3.4

### Fixes

#### Catalog & lists

- **Fixed pagination of titles sorted by creation date** — the second page of a list sorted by `createdAt` descending returned the first page again, so library grids repeated the same titles and admin catalog paging never advanced.
- **Image refreshes stop when the admin disconnects** — a closed bulk-refresh request no longer keeps downloading and encoding artwork in the background.
- **Large orphan purges and catalog-wide refresh enqueues yield between pages** — the HTTP listener keeps answering while these admin sweeps run.

#### Playback & storage

- **Hung storage no longer wedges playback** — file stats, playlist reads, segment waits and temp cleanup have deadlines, so a dead NFS/CIFS mount fails the operation instead of holding a session, its seek lock and its capacity slot forever.
- **Subtitle extraction is bounded** — a stalled FFmpeg decode releases its extraction slot, and deleting or editing a subtitle no longer waits on it forever.
- **On-demand media checks are bounded** — the decode duration is capped, FFmpeg has a deadline, and closing the request stops the work.

#### Scanning & libraries

- **A path-scoped scan compares removals against that path's own rows** — a partially mounted multi-path library can no longer purge a smaller path while staying below the library-wide mass-removal threshold.
- **Unreachable library roots short-circuit removal checks** — a scan no longer spends one 15-second timeout per file after it already knows the storage is unavailable.
- **Directory reads and watcher startup are bounded** — sidecar reads, log walks and watcher reconciliation survive a hung mount, and watcher startup no longer delays `app.listen` by 15 seconds per path.
- **Continuous filesystem activity eventually triggers a scan** — the debounce now has a maximum deferral instead of waiting for a quiet window that a growing download never provides.

#### Workers & plugins

- **Plugin setup and route handlers are time-boxed** — a plugin that never answers returns a timeout instead of blocking the global lifecycle lock or the admin panel.
- **Metadata and subtitle provider calls have a deadline** — one hung provider no longer poisons the in-flight cache for every later lookup.
- **Plugin HTTP calls have a deadline** — a plugin's outbound request cannot keep an install, refresh or route handler alive forever.
- **Worker shutdown waits for the poll in flight** — jobs can no longer start after the drain snapshot, and retry delays are capped at one day.
- **Interrupted downloads stay resumable** — server rescue or shutdown leaves the row pending instead of marking it failed and making the requeued job a no-op.
- **Plugin package staging uses the data disk** — installing a large package no longer fills a RAM-backed `/tmp` on NAS and container hosts. Package and update archives are extracted on a worker thread, so the server keeps answering during unpacking.

#### Realtime

- **Idle WebSocket clients get a server heartbeat** — a client that only listens is no longer disconnected every minute for not sending its own ping.
- **Realtime connections are capped per user and server-wide** — a buggy client or account cannot open sockets until the process runs out of memory.

#### Updates & maintenance

- **SQLite integrity checks no longer freeze the server** — `quick_check` runs in a child process with a deadline.
- **Support log bundles are capped** — the bundle stops at a fixed size and honours client disconnects instead of reading every log into memory.
- **Updates restart correctly under both systemd scopes** — the unit manager owns the stop/start pair, so its `SIGTERM` no longer forces an early exit.
- **A cleanup failure no longer turns a successful update into a failed one.**
- **Expired authentication sessions are pruned daily** instead of accumulating until their token is presented again.

# v1.3.3

### Fixes

#### Plugins & integrations

- **Fixed plugin pages and dialogs showing 404** — plugin data requests sent with GET, such as the trailer dialog, return the plugin's content again.

# v1.3.2

### Features

#### Playback

- **Software-transcode capacity cap** — software video transcodes are capped from measured CPU capacity (2–4) to keep cores free for the interface. Hardware transcodes and remuxes are unaffected; `stream.maxSoftwareTranscodes` overrides the cap (`0` = automatic).

### Fixes

#### Playback & streaming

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

#### Libraries, scanning & metadata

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

#### Plugins & integrations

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

#### Workers & background operations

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

#### Administration, security & reliability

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

#### Runtime

- **Bun 1.4.4** — the bundled runtime now includes security fixes for TLS, WebSocket, `Bun.password`, `Bun.serve`, `bun:sqlite` and the package manager.

### Performance

#### Database & query efficiency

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

#### Library scanning

- **Lower scan memory** — a 100,000-file scan peaks at **148–150 MB** instead of **165–166 MB**, with scan time unchanged.

#### HTTP, caching & resource usage

- **Faster bulk watch-state checks** — 500 files are checked with bounded concurrency instead of one by one.
- **Less per-request work** — paths and credentials are parsed once; static assets skip session/profile lookups; 4,000 authenticated asset requests **773 → 740 ms**.
- **Faster compression** — low-core hosts use faster compression; a 617 KB details payload **1.16 → 0.77 ms**.
- **Less response copying** — a 64 KB body copy **0.88 → 0.015 ms**.
- **Better response and image caches** — similar-title and admin requests are coalesced, insight caches invalidate per profile, and rewritten images stay newest. Provider caches now share a RAM-based budget.
- **Faster plugin reads** — a cache-miss manifest read **0.405 → 0.022 ms**.
- **Less worker and cleanup overhead** — due jobs run concurrently; bulk deletes collect active sessions once; maintenance yields between batches.
- **Faster first-run checks** — setup checks whether an account exists instead of counting users.

#### Trickplay generation

- **Faster trickplay rendering** — independent sprite grids render concurrently within a CPU budget. A 10-minute 1080p source with 300 frames **17,390 → 6,524 ms** (2.67×).
- **Fixed trickplay slowing the whole machine** — at most two sprite grids render at once, and each seek decodes on one thread, so generating trickplay no longer saturates every core and several gigabytes of memory.

#### Performance measurements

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

# v1.3.0

### Features

#### Libraries & metadata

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

#### Playback, streaming & profiles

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

#### Downloads, watchlist & notifications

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

#### Administration, audit & observability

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

#### Authentication, API & configuration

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

#### Plugin administration & interface control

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

### Fixes

#### Library scanning & metadata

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

#### Cache invalidation & data consistency

- **Catalog caches update after metadata changes** — artwork changes, title creation/deletion/merge, orphan purges, refreshes and scans now invalidate affected catalog caches, including people, companies, genres, keywords and collections.
- **Catalog entity edits invalidate lists** — creating, editing, deleting, reordering or refreshing genres, companies, keywords, people, episodes and collections now clears affected cached list responses.
- **Notification lists update immediately** — creating notifications clears the recipient's cached list alongside the unread badge, including batched new-episode notifications.
- **Discover and insights reflect completed playback** — finishing a movie or episode invalidates the profile's cached Discover view and insights.
- **Avatar changes invalidate cache after commit** — profile cache invalidation now occurs after the avatar transaction commits, preventing the previous avatar from being served for several seconds.
- **Profile default changes invalidate effective preferences** — saving or resetting `profiles.defaultPreferences.*` flushes cached responses that include effective preferences.
- **Settings audit records actual values** — the audit trail now stores saved settings correctly instead of recording an empty `{}` as the "after" state.

#### Authentication, API & error handling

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

#### Plugin lifecycle & configuration

- **Disabled plugins no longer serve UI assets** — the plugin UI asset endpoint returns `404 plugin.not_found` unless the plugin is enabled.
- **Upgrades preserve disabled state** — upgrading or reinstalling a disabled plugin no longer re-enables it.
- **Plugin rate limits are isolated** — each plugin now has its own per-profile rate-limit bucket instead of sharing one across all plugin routes.
- **Notification channel failures are visible** — administrators receive a notification when an external channel starts failing, with repeated failures suppressed until delivery succeeds again.
- **Required plugin fields cannot be saved blank** — configuration updates reject empty required fields with `plugin.config_invalid` and identify the field. Existing stored values count as set.
- **Plugin configuration errors are no longer silent** — unreadable configuration files and failed reloads after saving are logged; broken plugin packages appear as failed entries until fixed.
- **Plugin settings report validation errors** — invalid setting values include allowed `min`/`max` bounds through `admin.settings.invalid_value`; unknown keys return `admin.settings.unknown_key` instead of being silently dropped.
- **Plugin and repository errors are more specific** — archive checks and plugin repository operations report stable codes and parameters for the exact failing check rather than generic error categories.

#### Streaming & FFmpeg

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

#### Database, updates & operations

- **Failed database backups report a specific code** — unsuccessful backups return `database.backup_failed` with the backup process exit status; detailed diagnostics remain in server logs.
- **Update failures and rollback are recorded** — failed installs and rollbacks, exhausted worker retries, and disk/memory pressure now create persisted administrator notifications, deduplicated per failure over six hours.
- **Collection membership survives title merges** — merging title versions transfers source collection memberships to the target without duplicating an existing target entry.
- **Admin user creation returns the correct status** — creating a user now returns `201 Created`, and list pages below page 1 are clamped to the first page.
- **Clearer setting feedback** — settings validation reports range limits and unknown keys instead of silently dropping invalid changes.
- **Worker and scan timing is configurable** — library-scan, download-processing and per-path scan timeouts can be adjusted through their respective settings, with changes applying to newly started work.
- **Database maintenance is safer** — backup creation checks database integrity before writing a snapshot, and restore creates a recoverable copy before replacing the database.

#### Analytics & reporting

- **Interrupted playback counts in admin analytics** — sessions ending before a title finishes count toward plays, watch time, leaderboards, top titles and recent plays after `system.analytics.minPlaySeconds` (default 60 seconds, range 0–3600). `completedPlaysCount` distinguishes finished plays from `totalPlaysCount`. Watch history and insights remain unchanged; interrupted sessions follow watched-history retention settings.
- **Failed operations are visible to administrators** — important worker, update and resource-pressure failures persist as notifications instead of being broadcast only to connected dashboards.
- **Log truncation is reported** — admin log responses identify when only the last 2 MiB are served, enabling the viewer to communicate that search and pagination cover a limited window.
- **Watch-state and recommendations remain consistent** — repeated watched actions no longer inflate history, completed episodes advance Continue Watching, and titles marked "not interested" are excluded from recommendations and Trending.

#### Compatibility notes

- **List response fields changed** — clients must migrate from `items`, `jobs` and `sessions` to `data` for the affected endpoints. Admin search parameters on users, logs and worker jobs now use `q`.
- **Existing profile databases** — new profile preferences such as `hdrMode`, `hideRatingOverlay`, `resumeRewindSeconds`, `watchlistAutoRemoveWatched`, `mutedNotificationTypes` and `hiddenPages` use the existing preference storage unless a specific migration is noted above.

# v1.2.2

### Features

- **Plugins can extend the web UI Content-Security-Policy** — `plugin.json` may declare `csp` sources for `img-src` / `media-src` / `connect-src` / `font-src` / `frame-src` (plain origins only; script and style directives are never extendable). The server validates them and appends them to the SPA policy, so plugin-provided artwork and embedded players load — TMDB/OMDb poster options and YouTube trailer embeds no longer get blocked by the built-in `img-src`/`frame-src`.

### Fixes

- **Watchlist hydration was broken twice over** — `fields` + `hydrate=true` failed response validation (the projection dropped `profileId`/`updatedAt` the hydrated contract requires), and even with that fixed the response union resolved to the deep-partial projected branch first, whose normalization silently stripped every embedded `metadata` card — the page then rendered empty. `fields` is ignored while hydrating and the hydrated branch is matched first.
- **Direct `/index.html` requests missed the same-origin API marker** — only the SPA fallback injected `<meta name="reelvault-api-origin">`; a direct `/index.html` (what the PWA precache fetches) was served raw and cached for an hour, so the installed app shell fell back to the `api.*` subdomain heuristic and its API calls were blocked by `connect-src 'self'`. The HTML entry transformation now applies to direct requests too.
- **Plugin schemas could reference undeclared dialogs** — a `button` or `onMount` `openDialog` action pointing at a dialog missing from `ui.json` produced a dead button (the host silently ignores unknown dialogs). Manifest validation now rejects unknown dialog references in inline schemas and `schemaRef` files.
- **SQLite writes could freeze the server behind an open transaction** — a standalone write on the main connection busy-waited inside SQLite while a transaction held the write lock, blocking the event loop and failing with `database is locked` (observed on scan enqueues, worker cancellation and audit inserts). Every write through the main client now queues on the same in-process lock as transactions — reentrant, so nested writes and prepared statements are covered — and statements issued inside a transaction use the transaction connection instead of the main one.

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

# v1.2.0

### Features

- **Watchlist hydration** — `GET /me/watchlist?hydrate=true` now returns full metadata cards in one request instead of a list → metadata request waterfall.
- **Batch playback suggestions** — `GET /me/playback-suggestions?metadataIds=` handles up to 50 metadata IDs in one request.
- **Admin dashboard view** — added `GET /admin/dashboard-view`, combining dashboard stats, libraries, worker operations, audit feed, error logs and update status.
- **Stable remote-access check codes** — checks now return structured `{ id, ok, code, params }` results so the client can handle translations consistently.
- **Audit-log retention** — added `system.database.auditRetentionDays` (default `180`; `0` = unlimited) with daily indexed cleanup.
- **Worker progress over WebSocket** — live progress is now delivered through throttled `worker:progress` events instead of polling.
- **Configurable log level** — `LOG_LEVEL` now supports `trace`–`fatal` (default `info`); the debug log file is created only for `debug`/`trace`.

### Fixes

#### Database & data integrity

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

#### Authentication, profiles & access control

- **Private response cache** — cache and request-dedup keys now include `x-api-key`; GET and HEAD are also kept separate.
- **Protected playback artifacts** — access-controlled artifacts are now `Cache-Control: private`.
- **Quick-connect PIN profiles** — paired devices now receive the correct profile PIN fingerprint for both pairing and voucher flows.
- **API-key PIN bypass** — machine credentials now go through the same profile PIN check as other credential types.
- **Server settings validation** — invalid values now fail with `admin.settings.invalid_value` instead of silently replacing stored values with defaults.
- **Cancelled streaming sessions** — late ffmpeg attach and EOF can no longer revive a cancelled session.
- **Stale download recovery** — interrupted downloads are reconciled at startup; missing sources fail immediately and exhausted retries become failed jobs.
- **Avatar cleanup** — replacing an avatar now removes the previous image when it is no longer referenced.

#### Media, playback & subtitles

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

#### Scanner & libraries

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

#### Plugins, workers & operations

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

#### Other fixes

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

### Performance

The performance work focuses on reducing unnecessary database work, request waterfalls, filesystem operations and repeated per-item processing.

#### Database & queries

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

#### HTTP & middleware

- **Request-path reuse** — route classifiers reuse the already-parsed pathname.
- **Cached origin/security data** — dynamic origin rules, PIN fingerprints and HKDF secrets are memoized; IPv4 range masks are precomputed.
- **Fewer filesystem checks** — security headers avoid unnecessary `stat` calls on API/plugin/health requests.
- **Batch endpoints** — watchlist hydration, playback suggestions and the composite admin view eliminate client-side request waterfalls.
- **Compression fast paths** — cheap response/content-encoding checks run before full negotiation.
- **Faster header parsing** — single-token `Accept-Encoding` and single-validator `If-None-Match` cases use fast paths.

#### Scanner & media processing

- **Memoized parsing** — repeated season/episode extraction and ignore-root normalization are cached.
- **Batch sidecar processing** — roots and ignore patterns are resolved once per batch/root.
- **Concurrent cleanup events** — stale-media plugin notifications no longer wait on handlers one-by-one.
- **Streaming trickplay writes** — sprites are streamed from `BunFile` instead of buffered in memory.
- **Image-cache eviction** — write-order tracking avoids repeated `readdir`/`stat` sweeps; steady-state eviction performs 0 filesystem `stat` calls.

#### Plugins & artifacts

- **Concurrent plugin loading** — repository catalogs load in parallel.
- **Cheaper plugin runtime setup** — warm SDK shims avoid repeated initialization.
- **Faster mirroring** — large plugin trees require fewer filesystem operations.
- **Faster quota totals** — artifact totals are aggregated without repeatedly walking files.
- **Cheaper events** — events without subscribers return faster.
- **Faster trickplay enqueueing** — enqueue overhead is substantially lower.

#### Logging & caching

- **Logger sanitizer fast path** — benign strings skip deep cloning (~2.2× faster); credential-bearing records retain the safe path.
- **Cache invalidation** — artwork and log-tail caches invalidate immediately when their sources change.
- **Cached audit parsing** — repeated audit status polls reuse parsed results.
- **Lower default log volume** — default `info` logging reduced a 3,000-request browse workload from 1.93 MB to 0.90 MB (~53% less), with no measurable HTTP throughput change.

#### Workers & streaming

- **WebSocket progress delivery** — worker progress uses throttled broadcasts instead of client polling.
- **Admin-only fan-out** — worker events are sent only to admin sockets; with 100 connections/1 admin, sends dropped from 2,000,000 to 20,000.
- **Reduced deadline writes** — trigger-less workers no longer write unchanged deadlines.
- **Lower polling frequency** — playlist start-cushion polling dropped from every 20 ms to 100 ms, reducing reads ~100 → ~20 per start.
- **Lean ffmpeg logs** — streaming/transcode runs use `warning -stats`; a 120 s 1080p operation log dropped 6,374 → 3,972 bytes (~38%).

### Performance benchmarks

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

### Additional measurements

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

# v1.1.0

> [!WARNING]
> **Updating from v1.0.0 or v1.1.0 requires a manual step.** Those releases shipped with a bug that prevented the built-in updater from installing anything (archive installs were misdetected as `"dev"`). The in-panel updater works **from this version onward** — to reach v1.1.1, run the v1.1.1 installer over your existing installation (it preserves `data/`, `settings.env` and `web/`).

### Fixes

- **Panel-driven updates were refused on archive installs** — the install root was computed from the wrong module directory level, so environment detection reported `"dev"` instead of `"archive"` and every install failed with `update.install_unsupported_install_type` (v1.0.0 and v1.1.0).
- **Update extraction failed on server releases** — archives ship `node_modules/.bin` as relative symlinks, which the tar extractor rejected as unsupported. Symlinks are now validated (relative targets must stay inside the extraction root) and created after all regular entries have landed; absolute, target-less and out-of-tree links remain rejected.
- **Server could not boot after an update swap** — permission bits were not restored from the tar headers, so `start.sh` and the bundled `bun` binary lost their executable bit.
- **`start.sh` failed on a bare `settings.env`** — `$APP_BUN_FLAGS` was expanded without a default under `set -u`; it now defaults to empty.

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
