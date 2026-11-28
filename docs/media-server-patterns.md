# Media-server patterns: external research

What Jellyfin, Plex, Emby and similar servers actually publish about library queries, pagination, facets/filter options, watch state, sessions/playback reporting, plugin hooks and webhooks — and what ReelVault 1.4.0 should take from it. Every external URL below was accessed **2026-11-29**; quoted text is verbatim from the cited page or source file. Where a capability could not be verified in a primary source, this guide says so instead of guessing.

## Sources

| Id | Source | Used for |
| --- | --- | --- |
| J1 | [Jellyfin `ItemsController.cs` (master)](https://raw.githubusercontent.com/jellyfin/jellyfin/master/Jellyfin.Api/Controllers/ItemsController.cs) | item query parameters, access filtering, search path, legacy alias |
| J2 | [Jellyfin TypeScript SDK `UserItemDataDto`](https://typescript-sdk.jellyfin.org/interfaces/generated-client.UserItemDataDto.html) | watch state fields |
| J3 | [Jellyfin `PlaystateController.cs` (master)](https://raw.githubusercontent.com/jellyfin/jellyfin/master/Jellyfin.Api/Controllers/PlaystateController.cs) | playback start/progress/stop/ping |
| J4 | [Jellyfin webhook plugin README](https://github.com/jellyfin/jellyfin-plugin-webhook) and [NotificationType.cs](https://github.com/jellyfin/jellyfin-plugin-webhook/raw/refs/heads/master/Jellyfin.Plugin.Webhook/Destinations/NotificationType.cs) | event catalog, template variables |
| J5 | [Jellyfin Webhook Plugin for Notifications](https://jellyfin.org/docs/general/server/notifications) | per-notification enablement and user scoping |
| P1 | [Plex Media Server API](https://developer.plex.tv/pms/) | pagination, response customization, media queries, features, versioning, endpoint list |
| P2 | [Plex Webhooks](https://support.plex.tv/articles/115002267687-webhooks/) | webhook events and payload |
| E1 | [Emby `ItemsService/getItems`](https://dev.emby.media/reference/RestAPI/ItemsService/getItems.html) | item query parameters and result shape |
| E2 | [Emby Browsing the Library](https://dev.emby.media/doc/restapi/Browsing-the-Library.html) | list-vs-detail payload, sorting, fields, query-based views |
| E3 | [Emby API pagination and changing result sets](https://emby.media/learn/articles/automation/api/requests/Automation-Pagination.html) | offset instability, cursor caveat |
| E4 | [Emby Automatic Type Discovery](https://dev.emby.media/doc/plugins/dev/Automatic-Type-Discovery.html) | plugin extension interfaces |
| E5 | [Emby Webhooks](https://emby.media/support/articles/Webhooks.html) | webhook delivery model |

## Library queries: one rich query shape, not one endpoint per filter

- **Jellyfin** funnels grids and filtered views through `GET /Items` with a large, explicit parameter list. The controller documents `startIndex` as *"The record index to start at. All items with a lower index will be dropped from the results"* and `limit` as *"The maximum number of records to return"* (J1). Multi-value filters use `CommaDelimitedCollectionModelBinder` or `PipeDelimitedCollectionModelBinder` per parameter — for example genres are pipe-delimited, years comma-delimited. `fields` is a comma-delimited list of extra DTO fields; `filters` is a comma-delimited enum list including `IsUnplayed`, `IsPlayed`, `IsFavorite`, `IsResumable`, `Likes`, `Dislikes`. `enableUserData` and `enableTotalRecordCount` are explicit toggles (J1).
- Access control travels with the query: *"folder.GetItems applies user-access filtering via the InternalItemsQuery's User."* (J1). A browser-supplied `userId` is resolved through the authenticated principal, not trusted as a scope escape.
- **Emby** has the same family of shapes on `GET /Items` and `GET /Users/{UserId}/Items`: `StartIndex`, `Limit`, `Fields`, `SortBy`/`SortOrder`, `Filters` (`IsFolder`, `IsUnplayed`, `IsPlayed`, `IsFavorite`, `IsResumable`, `Likes`, `Dislikes`), `EnableUserData`, and a `QueryResult_BaseItemDto` of `Items` + `TotalRecordCount` (E1). It adds keyed-style navigation parameters: `StartItemId` — *"Skip through the list until a given item is found"* — and `NameStartsWithOrGreater` / `NameLessThan` (E1). Emby also distinguishes detail from list payloads: *"When you request a single item using the /Users/{UserId}/Items/{Id} api, you will get back the entire item. When requesting lists of items, the data coming back will be much smaller"* (E2).
- **Plex** exposes the same ideas through headers and provider features. Pagination uses `X-Plex-Container-Start` and `X-Plex-Container-Size`; a `MediaContainer` carries `offset`, `size` and optional `totalSize`. A `limit` query parameter bounds the result without returning the full total: *"When using `limit`, the total size of the collection is not returned"* and *"the request may be more efficient when using `limit`, since the total size doesn't have to be known"* (P1). Response customization is `includeFields`, `excludeFields`, `includeElements`, `excludeElements`, plus `includeOptionalFields`/`includeOptionalElements` (P1).
- Plex also publishes a query-string language: typed operators (`=`, `!=`, `>>=`, `<<=`, string `==`/`<=`), field scoping (`show.title`, `episode.year`), `sort=title,index:desc`, `group=title` and `limit` (P1). This is a client-facing DSL, not a typed enum per resource.

**Takeaway:** all three converge on a single query surface with explicit sort, filter, projection and pagination parameters, plus a small-list DTO distinct from the detail DTO. They differ in transport (query vs headers) and in how much query expressiveness is exposed.

## Pagination: offsets everywhere, with documented drift

- Jellyfin and Emby both use index + limit (J1, E1). Emby's own documentation warns why that is not a snapshot: after an insertion, *"The request at offset two now returns B C, repeating B"* and *"A deletion before the next offset can instead cause an item to be skipped"*; it concludes that *"A server-supported snapshot or suitable cursor mechanism can provide a different traversal contract when available; do not infer that guarantee from StartIndex alone."* (E3).
- Plex adds a focus-key mode: `X-Plex-Container-Focus-Key` centres a page on an item (P1). This is a positional navigation aid, not a stable cursor.
- Emby's `StartItemId` / `NameStartsWithOrGreater` / `NameLessThan` (E1) are the closest published relatives of keyset navigation, but Emby does not document an opaque resume token in the sources checked here. No keyset cursor was verified for Jellyfin or Plex either.

**Takeaway:** an opaque `nextCursor` with a unique tiebreaker is a ReelVault improvement over the published patterns, not something copied from them. Keep `hasMore` for offset pages too, and never promise a snapshot for an offset traversal.

## Facets and filter options

- Plex tells clients to discover filter and sort metadata rather than hard-code it: *"Don't call `/library/sections/X/filters|sorts`. You can get all that information (and more) in a single call by hitting `/library/sections/X?includeDetails=1`."* (P1). Its API also documents section `filters`, `sorts`, first-characters, codecs and audio-layout endpoints (P1).
- Jellyfin's item DTO exposes `GenreItems`, `TagItems` and `Studios` name/id pairs through `Fields` in Emby's reference model (E1); the Jellyfin controller supports explicit `genreIds`, `studioIds`, `tags`, `years` filters (J1). A dedicated Jellyfin facet-counts endpoint was **not** verified in these sources.
- Emby's `BaseItemDto` includes `GenreItems`, `TagItems`, `Collections` and `UserData` (E1). A dedicated Emby facet-counts endpoint was **not** verified in these sources.

**Takeaway:** server-provided filter values are established practice; counts plus an `exhaustive` flag are a ReelVault-specific refinement. Do not claim the other servers expose facet counts until verified.

## Watch state and playback sessions

- Jellyfin's `UserItemDataDto` carries `IsFavorite`, `PlaybackPositionTicks`, `PlayCount`, `Played`, `PlayedPercentage`, `LastPlayedDate`, `Rating`, `Likes` and `UnplayedItemCount` (J2). The controller includes it on demand via `enableUserData` (J1).
- Emby's `UserItemDataDto` has the parallel set: `Rating`, `PlayedPercentage`, `UnplayedItemCount`, `PlaybackPositionTicks`, `PlayCount`, `IsFavorite`, `LastPlayedDate`, `Played` (E1).
- Jellyfin's playstate controller records `POST /Sessions/Playing`, `/Sessions/Playing/Progress`, `/Sessions/Playing/Stopped` and `/Sessions/Playing/Ping`, all returning 204 and keyed by a `PlaySessionId` (J3). It also marks played/unplayed through `/UserPlayedItems/{itemId}`. Notably, its `ValidatePlayMethod` downgrades a reported `Transcode` to `DirectPlay` when no matching transcoding job exists (J3) — a reminder that reported state and actual work can diverge.
- Plex documents Timeline features (`mark played`, `unplayed`, `report media timeline`) and Rate features, with `timeline` declared as a provider feature key (P1). Its webhook catalog includes `media.pause`, `media.play`, `media.resume`, `media.stop`, `media.rate` and `media.scrobble`, where scrobble means *"Media is viewed (played past the 90% mark)"* (P2). Plex sessions, playback history and session termination are listed endpoints (P1).
- Jellyfin's webhook plugin enumerates `PlaybackStart`, `PlaybackProgress`, `PlaybackStop`, `SessionStart`, `UserDataSaved`, `ItemAdded`, `AuthenticationSuccess`/`Failure`, `UserLockedOut` and plugin lifecycle events (J4). Its README lists template variables including `PlayMethod`, `PlayedToCompletion` (*"Only when `NotificationType == PlaybackStop`"*), `Provider_tmdb` and per-stream codec/language fields (J4). Notification types can be enabled individually and scoped to specific users (J5).

## Plugin hooks and extensibility

- Emby discovers plugin types automatically: *"Implement this interface and it will become part of the system"*; the list includes `IServerEntryPoint`, `IService` (custom API endpoints), `IScheduledTask`, `IIntroProvider`, `IImageEnhancer`, `IItemResolver`, `IMetadataSaver` and `ILibraryPostScanTask` (E4). This is a powerful in-process extension model with no capability declaration in the cited page.
- Jellyfin's webhook plugin consumes typed events through `IEventConsumer<TEventArgs>` registrations and points authors to the server's eventing service for future events (J4). This is an observe-after-it-happened model, comparable to post-commit events.
- Plex's media providers advertise **features** (`metadata`, `match`, `content`, `manage`, `timeline`, `rate`, `playqueue`, `continuewatching`, …) with keys, and clients are told to *"Gate management functionality on the `manage` feature"* and to read feature keys instead of hard-wiring paths (P1). Provider responses declare `identifier`, `title`, `version` and a `Feature` array (P1).

## Versioning and compatibility

- Plex introduced API versioning late: *"PMS has never used API versioning before the creation of this document"*, clients send `X-Plex-Pms-Api-Version`, and missing header means version `0.0` (P1). Versions list explicit changes and supported server builds (P1).
- Jellyfin keeps old paths for compatibility: the legacy `/Users/{userId}/Items` action is marked `[Obsolete("Kept for backwards compatibility")]` and excluded from the API explorer (J1). The same file shows defaults being applied when the client omits sort/type selection (J1).
- Emby documents JSON or XML via `Content-Type` and two authentication modes: user login and a static API key for integrations (E1's documentation family, [REST API access](https://dev.emby.media/doc/restapi/index.html)).

## Recommendations for ReelVault 1.4.0

1. **Keep the one `Page<T>` envelope** (`data`, `page`, `limit`, `total`, `totalPages`, `nextCursor?`, `hasMore`, `facets?`) from `query-contract.md`. The three servers expose totals and offsets in different shapes; a single envelope with `hasMore` for both modes is the cleaner contract. `total` may be `null` only in cursor mode with count explicitly disabled, as already decided.
2. **Keep explicit typed parameters; reject a query DSL.** Plex's media queries show what a rich DSL buys (scoping, grouping, relative dates) and what it costs in client complexity and index safety. D-003 already chose typed enums per resource; borrow Plex's *idea* of server-advertised field metadata, not its operator syntax.
3. **Add keyset only where implemented.** Expose `nextCursor` for supported sorts, with an opaque payload and unique `id` tiebreaker, and keep offset pagination with `hasMore = page < totalPages` elsewhere. Document that an offset page is an observation, not a snapshot (E3).
4. **Expose filter values and facets server-side.** `GET /catalog/filter-options` plus `facets` with counts and `exhaustive` follows Plex's "ask the server what filters exist" guidance while adding explicit counts. A facet excludes its own filter. No local full-list fetch in the website.
5. **Model watch state as server facts plus actions.** Mirror the verified Jellyfin/Emby fields into ReelVault's `state` (`watched`, `inProgress`, `progress`, `rating`, `inWatchlist`) and keep `include=state` opt-in, as both servers gate user data behind an explicit flag (J1, E1). Never let the client derive the state from a play count.
6. **Bind playback reporting to a session id and make it idempotent.** Follow the Jellyfin start/progress/stop/ping lifecycle shape (J3) with a `playSessionId`, deduplicate replays, and make the server's decision the source of truth for play method — the Jellyfin `ValidatePlayMethod` behaviour shows why a reported method and actual transcoder work must not disagree.
7. **Extend the realtime event map with resync, not just notifications.** Jellyfin/Plex webhooks show a broad event vocabulary (J4, P2); ReelVault already has typed buses and should add envelope version/seq, `since`/`lastSeq` resync and cache-invalidation mapping. Keep auth/session revocation synchronous; webhooks remain fire-and-forget.
8. **Keep capability-scoped plugin hooks, not interface autodiscovery.** Emby's type discovery (E4) and Jellyfin's event consumers (J4) are in-process trust models. ReelVault's 1.4.0 model is hardened in-process with declared capabilities, consent diffs and post-hook validation (ADR-0009, `plugin-platform.md`); do not copy an unscoped hook model.
9. **Keep `/v1` and compatibility aliases.** Jellyfin's `[Obsolete]` legacy route and Plex's version header show two workable strategies. ReelVault already decided on `/v1`, aliases and `Deprecation`/`Sunset`; send the real `apiContractVersion` and never remove aliases in 1.4.x.
10. **Treat webhook signing and rate limiting as security work, not query work.** The public servers document event delivery but not a signing scheme in the cited pages (P2, J5, E5). HMAC + timestamp + nonce and abuse limits belong to the security streams; do not infer them from these sources.

### Explicitly out of scope for 1.4.0

- Plex's media query DSL (`>>=`, `group=`, `sourceType`, relative dates) and any generic `filter[field]` syntax.
- Faceting over every SQL column, arbitrary grouping, or a second query contract for "advanced search".
- Plex-style hubs, play queues, DVR/Live TV, download/sync queues and cloud-provider federation.
- Copying Jellyfin's `limit * 3` search-provider heuristic (J1) or its Handlebars template system (J4) as behaviour; those are implementation details of a different server.
- Process or WASM plugin isolation as a *required* feature: D-009/ADR-0009 makes hardened in-process the full 1.4.0 model, with stronger isolation an optional 1.4.x enhancement.
- Removing `/v1`, dropping compatibility aliases, or moving to `/v2` before 2.0.0.
- A new recommendation engine beyond the existing discover/query work, and speculative FTS trigram indexes.

## Verification note

All quotes were read from the linked primary documentation or source files on 2026-11-29. Claims about what ReelVault does come from `query-contract.md`, `server-capabilities.md`, `plugin-platform.md`, `security.md` and `release-1.4.0.md` in this directory — not from the external servers. Where a source did not document a feature (for example dedicated Jellyfin/Emby facet-count endpoints or an opaque cursor), this guide does not invent one.
