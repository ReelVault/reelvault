# TODO

Work found during the 1.3.2 code review that was deliberately **not** done in 1.3.2, plus the plan for
the 1.4.0 plugin hook points. Every item is written so that someone who has not seen the review — a
person or an AI agent — can pick it up without asking.

Before you start any item:

- Read `AGENTS.md` (architecture, layer rules, test gates, Definition of Done) and, for tests,
  `.claude/rules/testing.md`. The Definition of Done is `bun run format`, `bun run lint`, `bun run test`.
- 1.3.2 must not change the SDK (`@reelvault/sdk`, a separate repository: https://github.com/ReelVault/sdk)
  or the shape of data the API returns. That is why the items in part 1 wait for a release that bumps the SDK.
- An SDK change is made in the SDK repository, published, then `@reelvault/sdk` is bumped in this
  repository's `package.json` (and in the website and plugin repositories that consume it).
- A behavior change gets a `CHANGELOG.md` entry under the newest untagged heading.

---

## Part 1 — Deferred changes to returned data or to the SDK contract

### 1. Person biographies are always in the provider's default language

**Where:**

- SDK: `MetadataProvider.getPersonDetails?(externalId: string)` in `@reelvault/sdk/plugin` takes no
  options. Every other provider lookup takes `hints?: ProviderRequestHints` (`{ language?: string }`):
  `search`, `getDetails`, `getSeasonDetails`, `getEpisodeDetails`.
- Server: `fetchPerson(externalId)` in `src/plugins/capabilities/provider/catalog.service.ts` (cache key
  `${providerKey}:${externalId}` in `providerCaches().person`), called by `refresh()` in
  `src/services/catalog/people.service.ts`.

**Problem:** titles, seasons and episodes are fetched in the library's metadata language
(`resolveMetadataLanguage(metadataId)` in
`src/services/catalog/metadata/providers/library-metadata-language.resolver.ts`); 1.3.2 fixed the
refresh paths that forgot it. People cannot follow, because the SDK gives no way to pass a language,
so a Polish library shows Polish titles next to English biographies.

**Why deferred:** needs a new optional parameter in the SDK's provider interface.

**Proposed change:**

1. SDK: `getPersonDetails?(externalId: string, hints?: ProviderRequestHints)`. Optional, so existing
   providers keep working.
2. Server: `fetchPerson(externalId, language?)`, passing `{ language }` to the provider, and the
   language in the cache key (`${providerKey}:${language ?? ""}:${externalId}`) — otherwise two
   languages share one cached biography.
3. Decide which language a person gets. A person belongs to many titles in possibly different
   libraries. Recommended: the language of the library that holds most of the person's titles, falling
   back to the server's default metadata language; simpler alternative: the server default only.
   Write the choice down in the code comment.
4. Update the official TMDB provider plugin (plugins repository) to forward `hints.language`.

**Acceptance:** a test registers a real provider whose `getPersonDetails` records the hints it got and
asserts the stored biography for a person linked to a `metadataLanguage: "pl"` library. Do not stub the
provider service; register the provider the way `tests/plugins/provider.events.test.ts` does.

---

## Part 2 — 1.4.0: plugin hook points

Goal for 1.4.0: a plugin can observe and influence almost everything the server does — change
recommendation scores, refuse a login outside allowed hours, require an invitation code to register,
add providers, rewrite notifications. 1.3.2 prepared the infrastructure; this part lists what to add
and exactly where.

### What exists today

All extension points live in `src/system/extensions/`:

| Bus    | File                                   | Purpose                                                              | Today                                                                                 |
| ------ | -------------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| Events | `plugin.events.ts` (`pluginEventBus`)  | _after_ something happened; fire-and-forget, each handler time-boxed | names and payloads come from the SDK's `PluginEventDataMap` (`@reelvault/sdk/plugin`) |
| Hooks  | `plugin.hooks.ts` (`pluginHookBus`)    | _before_ core acts; a hook returns a changed candidate or rejects    | `beforeArtifactCreate`, `beforeMediaRecognition`, `beforeMetadataSave`                |
| Access | `plugin.access.ts` (`pluginAccessBus`) | allow/deny decisions                                                 | `PluginAccessContext` with `resource: "stream"`, `action: "play"`                     |

How the hook bus runs a hook (`PluginHookBus.run(name, candidate)`): the candidate is
`structuredClone`d and deep-frozen; each registered hook runs in turn with
`{ candidate }`, under `serverConfig.plugins.runtime.hookTimeoutMs` (5 s); a returned object becomes
the next hook's (frozen) candidate, `undefined` keeps the current one; a thrown
`PluginHookRejection` (created by `rejectPluginHook(message)` in the SDK) aborts the chain and is
rethrown to the caller; any other error or a timeout is logged and that hook is skipped.

Events published today (SDK `PluginEventDataMap`): `plugin.enabled`, `plugin.disabled`,
`library.scan.started`, `library.scan.completed`, `media.file.discovered`, `media.file.ready`,
`media.file.unavailable`, `media.file.identified`, `media.file.technical-data-updated`,
`media.markers.updated`, `metadata.search.requested`, `metadata.saved`, `metadata.refreshed`,
`artifact.created`, `notification.created`, `playback.session.started`, `playback.session.ended`,
`playback.lifecycle.started`, `playback.lifecycle.progress`, `playback.lifecycle.stopped`,
`playback.progress.updated`.

### Prerequisite: map a hook rejection to an API error

Today nothing converts `PluginHookRejection` into a `DomainError`: it reaches the HTTP layer as an
unknown error and the client gets a 500. Before adding any hook that can reject (login,
registration, stream start), map it once — in `PluginHookBus.run` itself, so no call site can forget:
catch `PluginHookRejection` and throw
`new DomainError("forbidden", error.message, { code: "plugin.hook_rejected", params: { hook: name, plugin: pluginId }, cause: error })`.
The message is for logs; the client receives the code and params (AGENTS.md: API responses never
carry user-facing text). Check how `src/api/middleware/domain-errors.middleware.ts` maps the
`forbidden` category (it should be 403) and add one boundary test.

### How to add a hook point (the recipe)

1. **SDK** (sdk repository): add the candidate type and the registration method to the `hooks`
   capability (`host.hooks.beforeX(handler)`, next to `beforeArtifactCreate` in `plugin/hooks`). The
   candidate is plain data the plugin may change — never a database row or a class instance.
2. **Server, the bus:** add the candidate type to the `PluginHookCandidates` interface in
   `src/system/extensions/plugin.hooks.ts`. The bus is generic over that map; nothing else changes there.
3. **Server, the plugin host:** map the new SDK method in `buildHooksCapability` in
   `src/plugins/lifecycle/host/plugin-host.factory.ts` to
   `scope.subscribeHook(pluginId, "beforeX", handler)` (it already accepts any key of the map).
4. **Server, the call site:** right before core acts, `const candidate = await pluginHookBus.run("beforeX", original);`
   then **validate what came back** — only the call site knows which fields a plugin may change. Run the
   result through the same rules as client input (schema, allow-lists, ownership). Follow
   `assertValidArtifactCandidate` in `src/services/artifacts/media-artifacts.service.ts`, which also
   re-checks the content-type allow-list after the hook (a 1.3.2 fix: a hook could otherwise store
   `text/html`).
5. **Tests:** register a real hook on `pluginHookBus` (unsubscribe in `afterEach`); never stub the bus.
   Cover: the changed candidate is applied, an invalid change is refused with its error code, and a
   rejection reaches the caller as `plugin.hook_rejected`.
6. **Docs:** the plugin guide on reelvault.org and the CHANGELOG.

### How to add an event

1. SDK: add the name and payload to `PluginEventDataMap`.
2. Server: `pluginEventBus.publish("x.y", payload)` _after_ the change is committed (outside the
   transaction), so a plugin never observes a write that is rolled back. Payloads carry ids and
   small fields, not whole rows.
3. Test: subscribe with `pluginEventBus.on(...)` and assert the payload (see
   `tests/plugins/provider.events.test.ts`).

### How to widen access decisions

Extend `PluginAccessContext` in the SDK (`resource: "stream" | "download" | "subtitle"`, matching
`action` values) and call `pluginAccessBus.check(context)` at each new gate, the way
`src/modules/streaming/sessions/stream-access.guard.ts` does for streams.

### Hook and event map

"Proposed" means the name is a suggestion to settle in the SDK. Every function named here exists
under that name today.

| Area                      | Hook before (candidate → what a plugin can do)                                                                                                                                         | Event after                                                                                    | Call site                                                                                                                                                                                                                                                                                                                             |
| ------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Registration              | `beforeUserRegister`: `{ email, name, ip, headers }` → refuse (e.g. missing or invalid invitation code in a header), normalize the name                                                | `user.registered` (proposed)                                                                   | `register()` in `src/services/auth/auth.service.ts`. Every account creation (self-registration, admin, setup) goes through Better Auth's `databaseHooks.user.create` in `src/integrations/better-auth/better-auth.config.ts` (its `after` callback is wired by `registerAuthListeners()`); a `before` there catches all paths at once |
| Login                     | `beforeUserLogin`: `{ userId, email, ip, method: "password" \| "quick-connect" \| "api-key" }` → refuse (hours, country, device)                                                       | `user.logged-in`, `user.logged-out` (proposed)                                                 | `login()` and `logout()` in `src/services/auth/auth.service.ts`; `redeem()` in `src/services/auth/quick-connect.service.ts`; Better Auth `databaseHooks.session.create` covers every session                                                                                                                                          |
| Account security          | —                                                                                                                                                                                      | `user.password-changed`, `user.two-factor-changed` (proposed)                                  | `changePassword()` in `auth.service.ts`; `enable()` / `disable()` in `src/services/auth/two-factor.service.ts`                                                                                                                                                                                                                        |
| Account administration    | `beforeUserCreate` (admin): `{ email, name, role }` → refuse, adjust the role                                                                                                          | `user.created`, `user.updated`, `user.deleted`, `user.banned` (proposed)                       | `create()`, `update()` (ban/unban happen inside it), `delete()` in `src/services/admin/admin-users.service.ts`                                                                                                                                                                                                                        |
| Profiles                  | `beforeProfileCreate`: `{ userId, name }` → refuse (profile quota), adjust                                                                                                             | `profile.created`, `profile.deleted`, `profile.switched` (proposed)                            | `create()`, `delete()`, `switch()` in `src/services/users/profiles.service.ts`; admin path `createProfile()` in `admin-users.service.ts`                                                                                                                                                                                              |
| Stream start              | `beforeStreamInit`: the playback decision (mode, bitrate, audio/subtitle tracks) → change it within the client's capabilities, or refuse                                               | `playback.lifecycle.started` (exists)                                                          | `createPlaybackSessionInternal()` in `src/modules/streaming/sessions/session-lifecycle.service.ts`, after `selectPlayback()` and before the capacity slot is reserved — a refusal must not hold a slot                                                                                                                                |
| Stream access             | `pluginAccessBus` (exists; widen `resource` to `download`, `subtitle`)                                                                                                                 | —                                                                                              | `assertActiveStreamAccess()` in `src/modules/streaming/sessions/stream-access.guard.ts`; download routes in `src/api/routes/v1/downloads.routes.ts` via `src/modules/downloads/downloads.service.ts`                                                                                                                                  |
| Seeking                   | `beforeSeek`: `{ sessionId, position }` → clamp, refuse                                                                                                                                | `playback.seeked` (proposed)                                                                   | `seek()` in `src/modules/streaming/seeking/seek.service.ts`                                                                                                                                                                                                                                                                           |
| Pause, resume, completion | —                                                                                                                                                                                      | `playback.paused`, `playback.resumed`, `playback.completed` (proposed)                         | `execute()` in `src/services/playback/heartbeat.service.ts`; `updatePlaybackProgress()` in `src/services/playback/playback-progress.service.ts` (the `completesTitle` branch marks a title watched)                                                                                                                                   |
| Recommendations           | `beforeRecommendationsRank`: `{ profileId, items: [{ metadataId, score }] }` → own multipliers, exclusions, injected titles (validate that every id exists and the profile may see it) | —                                                                                              | `getRecommendations()` in `src/services/users/discover/discover.service.ts`: after `scored.sort(...)`, before `applyDiversityFilter(...)` — re-sort after the hook                                                                                                                                                                    |
| Trending                  | `beforeTrendingRank`: `{ items: [{ metadataId, score }] }`                                                                                                                             | —                                                                                              | `buildTrending()` in `src/services/users/discover/discover-recommendations.service.ts`, before `scored.sort(...)`                                                                                                                                                                                                                     |
| File recognition          | `beforeMediaRecognition` (exists)                                                                                                                                                      | `media.file.identified` (exists)                                                               | `recognizeWithPluginHooks()` in `src/modules/recognition/recognition.service.ts`                                                                                                                                                                                                                                                      |
| Metadata save             | `beforeMetadataSave` (exists)                                                                                                                                                          | `metadata.saved`, `metadata.refreshed` (exist)                                                 | `src/services/catalog/metadata/providers/metadata-create.utils.ts`; `src/services/catalog/metadata/refresh/metadata-refresh.runtime.ts` (`transformMetadata`)                                                                                                                                                                         |
| Search                    | `beforeSearch`: `{ term, limit }` → rewrite the query (synonyms, transliteration); `afterSearchRank`: `{ titles, people, collections, genres }` → reorder or filter                    | `metadata.search.requested` (exists)                                                           | `searchGlobal()` in `src/services/catalog/metadata/records/reads.reader.ts` (the service entry); the query itself is `searchGlobal()` in `src/repositories/metadata-search.reader.ts`                                                                                                                                                 |
| Artifacts                 | `beforeArtifactCreate` (exists)                                                                                                                                                        | `artifact.created` (exists)                                                                    | `write()` in `src/services/artifacts/media-artifacts.service.ts`                                                                                                                                                                                                                                                                      |
| Offline downloads         | `beforeDownloadQueue`: `{ profileId, mediaFileId, quality }` → refuse (quota, schedule), change the quality                                                                            | `download.completed`, `download.failed` (proposed)                                             | `prepare()` in `src/modules/downloads/downloads.service.ts`; `finalizeDownload()` in `src/modules/downloads/download.runner.ts`                                                                                                                                                                                                       |
| Notifications             | `beforeNotificationCreate`: `{ userId, profileId, type, title, message, data }` → rewrite, mute (return a "skip" marker the call site honors)                                          | `notification.created` (exists)                                                                | `create()` and `createForAdministrators()` in `src/services/notifications/notifications.service.ts`                                                                                                                                                                                                                                   |
| Watchlist and ratings     | —                                                                                                                                                                                      | `watchlist.changed`, `rating.changed` (proposed)                                               | `add()`, `remove()`, `bulkUpdate()`, `clear()` in `src/services/users/watchlist.service.ts`; `rate()`, `delete()` in `src/services/users/user-ratings.service.ts`                                                                                                                                                                     |
| Libraries                 | `beforeLibraryCreate`: `{ name, type, paths }` → refuse (allowed roots), adjust                                                                                                        | `library.created`, `library.deleted` (proposed); `library.scan.started` / `.completed` (exist) | `createLibrary()`, `deleteLibrary()` in `src/services/libraries/crud.service.ts`                                                                                                                                                                                                                                                      |
| Server settings           | `beforeSettingsUpdate`: `{ changes }` → validate values a plugin owns, refuse                                                                                                          | `settings.updated` (proposed)                                                                  | `updateSettings()` in `src/services/admin/system-settings.service.ts` (`importSettings()` goes through it)                                                                                                                                                                                                                            |
| Media files               | —                                                                                                                                                                                      | `media.file.reassigned`, `media.file.deleted` (proposed)                                       | `src/services/media/media-files/maintenance/reassign.service.ts`, `remove.service.ts`                                                                                                                                                                                                                                                 |

### Rules for every new hook

- The candidate is data the plugin may change, never an object from a repository.
- The call site validates the result and passes it through the same checks as client input; a hook
  never gets more power than the user who triggered the action.
- A hook that can refuse is added only after the rejection mapping above exists.
- Hooks run in the request path with a 5 s budget each: keep candidates small and never call a hook
  inside a database transaction or while holding a lock (the artifact write is the documented
  exception: it runs under the per-owner write lock, so its hook must stay cheap).
- Plugins reach data through services (`src/services/**`), never repositories, so a plugin's own
  writes pass the same hooks and events as a core write.

---

## Closed in 1.4.0 without action

- **4.6 Full plugin isolation** — closed by the accepted ADR 0009 (`docs/adr/0009-plugin-runtime.md`): 1.4.0 ships hardened in-process plugins, and process/worker isolation is deferred to 1.4.x as optional hardening. The spike (`scripts/spikes/plugin-isolation/`) shows a child process + JSON-RPC is a fault boundary, not a security boundary, and the SDK capability contract needs changes outside 1.4.0. The infinite-loop acceptance stays the target for that follow-up, not a 1.4.0 blocker.

- **Generic profile policies** — policies are named, administrator-defined rows whose rules come from a code registry (one JSON column, no migration per rule); a profile points at one policy or none, and Kids, Teens, Browse only and No downloads are templates. Plugins add rules through the `profilePolicy` capability. A restricted active profile can no longer change PINs, policies or other profiles.
- **5.1 Rating enforcement** — a policy's allowed-ratings list covers catalog browse and facets, direct title reads, search and discovery as well as playback access, and is included in the bootstrap profile so clients cannot request excluded titles by field projection.
- **5.1 Provider tags** — recognition keeps the fixed core vocabulary (`tmdb`, `tvdb`, `imdb`, `anidb`) plus providers a plugin registers; per-library tags would need a schema and settings contract plus a preview of reclassified files, so the current contract stays for 1.4.0.
- **5.2 Remaining constants** — download caps and sweep cadence, diagnostics/log/audit export caps, Discover list sizes and recommendation limits, session cache bounds, the backup-staleness multiplier and update-check TTLs stay as code defaults with hard bounds; no settings expansion in 1.4.0.
- **5.3 Plugin, session and notification security** — plugin consent fingerprints declared scope as well as capabilities; accounts can carry a session lifetime and idle timeout capped by the server setting; a signed, SSRF-guarded core webhook can be enabled with per-type routing and encrypted secret storage.
- **5.3 Per-user permission grants** — deferred, not an open 1.4.0 defect: grants and revokes with non-grantable admin powers need their own design and security pass, and `adminShell`/`requireAdmin` stay role-based. The legacy two-factor gap is closed: saving `auth.twoFactorMode` as `admins` or `all` is refused with `auth.two_factor_requires_admin` while no administrator has two-factor authentication, the same guard as `auth.enforceTwoFactor`.

- **5.1 User data adoption** — `admin:user-data-adoption` reads identity-bearing rows from a verified backup, requires an explicit owner/profile map, reports conflicts per item and applies transactionally with audit and cache invalidation; no HTTP or plugin surface. Preferences whose JSON blob keys cannot be resolved are reported, never heuristically rewritten.

- **5.4 Destructive operation safeguards** — settings import/reset, database restore and update install/rollback now show a server-derived preview, require a single-use token bound to the reviewed state, and report live progress with a poll fallback. Restore audit survives the database swap through a boot-read marker.
- **5.4 Per-item preview results** — aggregate dry-run counts are the accepted preview contract for sidecar rebuild and orphan metadata purge; a per-item payload would change the route and SDK contract, so it is outside 1.4.0.

- **4.7 Trickplay storage migration and budget** — `admin:trickplay-storage` and the generated-file maintenance panel move generations between central and sidecar storage with a dry run and per-item results, rewire rows without changing artifact ids, and report orphan directories. The core artifact budget now stats the volume that holds the previews. Pre-path-keyed blobs are recovered from a previous database backup (`recover --from-backup=<path>`); without one the command reports them as unmapped.

- **3.3 FTS ranking** — the ranking already shipped in 1.4.0 (candidate cap, prefix hits first and the fuzzy pass) is the accepted product decision, and no further candidate-cap or trigram rewrite is planned.
- **3.4 Collection poster previews** — a maintained preview table is not worth four invalidation paths; the fast path already returns the exact distinct-poster result.
- **3.6 Similar scoring precomputation** — the generation cache and one-statement trait load removed the cost that motivated precomputation, so a maintained trait vector is not worth it.
- **4.11 Route-specific HTTP timeouts** — the proxy timeout policy is documented in `docs/http-timeouts.md`; the app keeps its current timeout until Bun exposes a per-route one.

- **A9 Compression double-serialization (closed)** — the compression middleware stringifies an under-1-KiB JSON body to measure it, then Elysia serializes the same body again. Measured 2026-12-02 with the real middleware on a 535-byte JSON body (`accept-encoding: gzip, deflate, br`, 150 warmups / 300 samples, p50, three runs): 3,180–3,570 ns/request in the lean stack and 4,240–4,940 ns with security headers. Returning the measured bytes as a `Response` costs ~11% on p50 medians in this harness (4,860–5,230 vs 4,240–4,940 ns; the earlier harness measured +31–33%) because Elysia re-wraps every returned `Response`; a marker `Response` bypassed by a custom public `ElysiaAdapter`/`BunAdapter.handler.mapEarlyResponse` measured 3,560–3,630 ns against the lean 3,180–3,570 ns, no win. Returning the serialized string was inside noise here (3,340–3,470 ns; an earlier harness measured −4–9%) and does not typecheck: `MapResponse` is `Response | void`. A global `onAfterHandle` returning the string typechecks because the plugin schema is empty, but a route with `response: { 200: t.Object(...) }` answers 422 — the string is validated against the object schema — so it cannot be global. No Elysia-supported, type-safe path removes the duplicate serialization; revisit when `MapResponse` accepts a pre-serialized body or Elysia stops re-wrapping a returned `Response` (see `docs/architecture.md`).

---

## 1.5.0 — coordinated server and web updates (no update lockout)

This section comes from the 1.3.9 → 1.4.0 upgrade on 2026-12-02. The server was updated first and the
web UI was left at 1.3.9. `ApiContractProvider` then blocked the whole page with
`components_realtime_contract_mismatch` ("App version mismatch. Refresh the page in a moment."), so
the admin could no longer reach the Updates page to install the web component. The only way out was
the HTTP API (`POST /admin/update/install/preview` with `{"target":"web"}`, then
`POST /admin/update/install` with the returned `confirmToken`).

Nobody should need an API client to finish an update. Every item below is written so that an agent
who has not seen the incident can pick it up.

### What is true today

- The server publishes `API_CONTRACT_VERSION = "1.4.0"` from `src/config/version.constants.ts` in
  `/health` and `/bootstrap` (`src/services/server/health.service.ts`,
  `src/services/auth/bootstrap.service.ts`).
- The website compares it with the value baked into its JS
  (`website/src/components/providers/api-contract.utils.ts`,
  `website/src/components/providers/api-contract-provider.tsx`). An exact string mismatch reloads
  once and then renders a blocking screen. The screen has no update action.
- `server` and `web` are two independent update targets in `src/api/routes/admin/admin-update.routes.ts`.
  Each install needs its own preview token; the token is a 2-minute, single-use, actor-bound,
  fingerprint-bound value from `src/services/admin/maintenance-confirmation.service.ts`.
- The web release manifest carries `minServerVersion`; `src/services/updates/install/preconditions.guard.ts`
  refuses to install a web UI whose minimum server version is newer than the running server
  (`update.server_too_old`).
- `resolveWebVersion()` in `src/config/server/web-dist.utils.ts` reads `web/version.json`; the
  Updates page (`website/src/pages/admin/updates/updates-page.tsx`) already warns with
  `isWebIncompatible(...)` when the web release needs a newer server. It still requires two separate
  installs.

**Neither order is safe today.** Server-first leaves a newer contract than the UI can speak, so the
UI blocks. Web-first is refused by `minServerVersion`. A coordinated operation must therefore swap
both components under one confirmation, and the client must tolerate the short window while the
restart finishes.

### Design rules for this section

- No dead end: a mismatch screen always offers a way to repair it with the current session.
- One user intent = one preview and one confirmation. Never ask the admin to confirm the same plan twice.
- Download and verify every archive before the first file is swapped; an incomplete job must leave a
  consistent pair, or a single, documented recovery action.
- Contract changes are defined first in the SDK and consumed by the server and website
  (`rv-contract-sync`): add fields additively, never rename or remove `target`, `/v1`, or error codes.
- Prefer a new endpoint over widening `AdminUpdateTargetSchema` to `"all"`: existing callers switch on
  the two existing literals, and widening that union would make every one of those switches handle a
  value they were not written for.

### Item 1 — Escape action on the contract-mismatch screen (website)

**Where:** `website/src/components/providers/api-contract-provider.tsx`,
`website/src/components/providers/api-contract.utils.ts`,
`website/tests/ui/api-contract-provider.test.tsx`, new messages in
`website/messages/{en,pl}.json`.

**Problem:** the blocking screen is a terminal state for anyone who cannot use curl. The session
cookie is still valid, so the UI itself can finish the update.

**Proposed change:**

1. On mismatch, read both versions (`/health` already returns the server's; the UI build knows its
   own) and pass `{ serverVersion, webVersion }` into the blocked view.
2. Render a primary button "Update web UI" that calls
   `reelvault.admin.previewUpdateInstall("web")` followed by
   `reelvault.admin.installUpdate("web", { confirmToken })` using the existing SDK client, with the
   same error toasts and 2-minute token rules as the Updates page. Do not reimplement the preview
   logic in the component — reuse `useAdminUpdate` or the same client calls it uses.
3. Keep "Try again" as a secondary action. Show the versions and one sentence explaining that the
   server is newer than the page, so the state is understandable.
4. If the session is no longer valid, the button surfaces the normal auth error and points to login;
   it must not silently fail.

**Acceptance:** a UI test renders the blocked screen with server `1.4.0` / web `1.3.9`, asserts that
the update action exists, and asserts the two calls happen in order with the exact token returned by
the preview. A second test asserts that a successful install clears the blocked screen after a
health re-check. Break the button and both tests fail.

### Item 2 — Directional, bounded contract comparison (SDK + website)

**Where:** `website/src/components/providers/api-contract-provider.tsx`,
`website/src/components/providers/api-contract.utils.ts`,
`sdk/common/admin.ts` (`AdminUpdateStatusSchema`), `src/services/updates/update-status.service.ts`.

**Problem:** string equality cannot distinguish "server newer than page" (real mismatch) from "page
newer than server" (the harmless window inside a combined update), and it blocks during a restart.

**Proposed change:**

1. In the SDK, add an additive field to `AdminUpdateStatus`, for example
   `contractCompatibility: "matching" | "server_newer" | "web_newer" | "updating"`, computed by the
   server from `API_CONTRACT_VERSION` and the contract declared by the installed web release
   (`web/version.json` or a new optional `apiContractVersion` field there). Keep
   `apiContractVersion` as-is on `/health` and `/bootstrap`.
2. Website policy: `matching` → normal; `server_newer` → block plus the Item 1 action;
   `web_newer` → yellow banner, UI stays usable; `updating` → "Update in progress", no block for a
   bounded window (e.g. 30 s, then re-check and fall back to the other states).
3. Compare versions as semver, not as strings (`1.10.0` is newer than `1.9.0`). Reuse
   `src/utils/semver.utils.ts` on the server; the website needs its own small comparator or an SDK
   helper — do not import a server file into the website.
4. Keep the existing exact-match fallback for builds that predate `contractCompatibility`.

**Acceptance:** four table-driven tests cover the four states, including that `web_newer` never
renders the blocking screen and that `updating` expires after the pinned window. A UI test pins the
exit path from `server_newer` through the Item 1 action back to `matching`.

### Item 3 — One `install-all` operation (SDK + server + website)

**Where:** SDK `sdk/common/admin-maintenance.ts`, `sdk/common/admin.ts`,
`sdk/client/resources/admin.ts`; server `src/api/routes/admin/admin-update.routes.ts`,
`src/services/updates/install/{update-preview.service.ts,preconditions.guard.ts,install.runner.ts,apply.service.ts,restart.scheduler.ts}`,
`src/services/updates/{update-install.service.ts,update-history.service.ts,update-status.service.ts}`;
website `src/pages/admin/updates/updates-page.tsx`, `src/client/hooks/use-admin-update.ts`.

**Problem:** the admin must confirm two plans and hope the intermediate state is usable. The web
release's `minServerVersion` makes web-first impossible, while server-first blocks the UI.

**Proposed change:**

1. Add **additive** endpoints, keeping the existing ones unchanged:
   `POST /v1/admin/update/install-all/preview` and `POST /v1/admin/update/install-all`, with a
   confirmation token from the same `issueConfirmation` service. The token fingerprint covers both
   component plans, both versions, `force`, and the actor; a client cannot confirm only half.
   Mirror this for `rollback-all` only after install is proven.
2. Preview validates both components in one pass: releases exist, both archives download and pass
   SHA256, disk space is sufficient, `minServerVersion` is satisfied by the **target** server version
   (not the running one), active streams are reported, and the two target contract versions match.
   A mismatch is refused with a stable `update.contract_mismatch` error instead of starting a job.
3. Install order: download and verify both archives → swap `web/` (live immediately) → swap server
   files → schedule the single restart → write one history entry with both component versions.
   While the job is running, `/admin/update/status` reports `contractCompatibility: "updating"` so
   the page does not block on a reload during the swap window (Item 2).
4. Failure policy: a failure before the first swap changes nothing. A failure after the web swap but
   before the server swap leaves web-newer (recoverable via the server install still available), and
   the status/UI says exactly which component is at which version. Never silently roll one back.
5. `cancel` accepts a combined operation while it is still downloading; once swapping starts, the
   job runs to completion, as for a single component.
6. SDK: define the request/response schemas and the client methods first, then bump `@reelvault/sdk`
   in this repo and in `website/` (exact pin, published build). OpenAPI and the SDK parity test must
   agree; no hand-copied types in the website.

**Acceptance:**

- SDK schema tests pin the new literals and fields; server route tests cover 200, 409 for a stale or
  wrong-actor token, and `update.contract_mismatch`.
- An install test on the real filesystem asserts: both archives verified before any swap, exactly
  one history row, one restart scheduled, both `version.json` and server version at the target, and
  a failure before the swap leaves both components untouched.
- A UI test starts one preview and one install for both components and reaches a usable page after
  the restart without a second confirmation.
- A mutation that drops either component from the plan fails at least one test.

### Item 4 — Release-time version alignment gate (server + website CI)

**Where:** `.github/workflows/release.yml` in this repo and in `website/`, the release build scripts,
`src/config/version.constants.ts`, `website/src/components/providers/api-contract.utils.ts`,
`sdk/package.json`.

**Problem:** it is possible to publish a server release and a web release whose contract versions do
not agree; the update machinery then faithfully reproduces the lockout.

**Proposed change:**

1. Add a CI gate to both release workflows: for a tag `vX.Y.Z`, assert that the server's
   `API_CONTRACT_VERSION`, the website's `VITE_API_CONTRACT_VERSION` build value, the SDK version
   pinned by both repositories, and the generated `web/version.json` all resolve to `X.Y.Z`, or to
   an explicitly declared compatible pair. Fail the release on drift; do not auto-correct versions.
2. Publish `minServerVersion` in the web release manifest from the same source of truth as the
   contract check, so `preconditions.guard.ts` and `ApiContractProvider` cannot disagree.
3. Add a boot-time warning in `src/index.ts` when `resolveWebVersion()` differs from
   `SERVER_VERSION`; it must be a log line, not a startup refusal (API-only installs are valid).
4. Extend `/admin/update/status` with the compatibility field from Item 2 so a stale or mismatched
   pair is visible before anyone updates.

**Acceptance:** a CI test with deliberately mismatched constants fails the gate; a release with
matching constants passes. A server boot test with a stale `web/version.json` logs the warning and
still starts.

### Item 5 — Runbook and diagnostics for manual/older installs

**Where:** `START-HERE.md`, `docs/` (new page, no new top-level folder),
`CHANGELOG.md` under the newest untagged heading in all affected repos.

**Problem:** older installs were updated by hand, including one-off migrations. Two concrete symptoms
appeared in this incident:

- The database journal contained `20261008002004_scan_findings_probe_failed_reason`, a one-off tag
  from a build that generated its own migration; the official `20261008141731_1.2.2_release` later
  shipped the same change. Because 1.3.9 had no compatibility guard and 1.4.0 added one, upgrade
  started failing with `database.schema_newer`.
- The served web files were still 1.3.9 while the server was 1.4.0, producing the blocking screen.

**Proposed change:** document, as a recovery runbook (not an automatic code path):

1. Stop the unit, copy the database, then remove only the known superseded journal row:
   `DELETE FROM __drizzle_migrations WHERE name = '20261008002004_scan_findings_probe_failed_reason';`
   Run `db:migrate` and start. Do **not** weaken `assertSchemaCompatible()` for arbitrary unknown
   tags: that guard is what prevents a newer schema from being migrated over.
2. If the page is blocked, use the Item 1 action; if that is impossible (e.g. an expired session),
   the two API calls with the exact `confirmToken` from the preview are the documented fallback.
   Emphasise that the token is 2-minute, single-use, actor- and fingerprint-bound, and that preview
   and install must use the same session and the same `force` value.
3. For manual installs, state that `server/` and `web/` must be swapped together and that
   `web/version.json` is what the server reports as the installed web version.

**Acceptance:** the runbook is reviewed against the two incidents above and contains the exact SQL,
endpoints, and request bodies that resolved them. No code change is made to the migration guard as
part of this item.

### Order and Definition of Done

Implement Items 1 and 4 first: they remove the dead end and stop future drift with a small change
surface. Then Item 2, then Item 3 (the only one that touches the install pipeline and a restart
mid-operation). Item 5 is written alongside Items 1 and 2 and updated when Item 3 ships.

For every item: SDK `build`, `lint`, `check-types`, `test`; server `format`, `lint`, `test`;
website `format`, `lint`, `check-types`, `test`. Each behavior change gets a CHANGELOG entry in the
repository that owns it, under the newest untagged heading. The confirmation-service rules (2 min,
single use, actor + fingerprint) must still hold for the combined token; do not add a second,
weaker confirmation path.

## 1.5.0 — Chromecast (built-in feature, server toggle)

This section is one of the 1.5.0 items. The coordinated-update section above is the other one. Both ship in 1.5.0 as a minor release, because adding a backward-compatible feature is a minor bump under semver.

### Decisions already taken

- **Built-in, not a plugin.** A plugin cannot do this job, for three verified reasons:
  - Plugin HTTP refuses private addresses (`src/plugins/capabilities/plugin.http.ts`, `isPublicAddress` in `src/utils/url-guard.utils.ts`), and a Chromecast lives on the LAN.
  - No capability covers LAN discovery or device sockets (`sdk/plugin/vocabulary.ts`).
  - Plugin UI is declarative and the web CSP keeps `script-src 'self'` (`webUiContentSecurityPolicy` in `src/config/server/server.constants.ts`), so a plugin cannot load the Cast Sender SDK.
- **The sender lives in the clients.** The phone or the browser talks CASTv2 to the device. The server never speaks CASTv2 or runs mDNS. It only issues stream URLs.
- **Server toggle.** `cast` is a system setting, like `trickplay` and `downloads`, exposed as a field of `GET /capabilities`. Clients hide the Cast button when it is off. The server also refuses to issue cast URLs while it is off; hiding the button alone is not enforcement.

### Server (`reelvault`)

1. **Setting.** Add a `cast` definition next to the trickplay and downloads definitions in `src/config/definitions/`, and expose it in `serverCapabilitiesService.get()` (`src/services/server/server-capabilities.service.ts`). Decide the default. Recommended: off until the feature has been checked on a real device.
2. **Receiver-readable stream URLs.** A Chromecast sends no cookies, but HLS is cookie-authenticated today (`app/AGENTS.md` says the app replays the `Cookie` header on every segment). Add a short-lived token bound to one playback session and one media file, and have the streaming routes accept it. Recommended endpoint: `POST /playback-sessions/:sessionId/cast-url`, returning `{ url, expiresAt }`. Recommended lifetime: the length of the session, capped at a few hours. Decide whether the token is revoked when the session ends.
3. **Address the device can reach.** The server does not know its LAN address behind a reverse proxy. Check the existing remote-access settings (`sdk/common/remote-access.ts`) before adding a new setting.
4. **Device codecs.** No server change expected. The client passes the device's codecs in `CreatePlaybackSession.videoCodecs` and `audioCodecs`, and the existing decision code (`src/modules/streaming/decisions`) picks direct play or transcode.
5. **Tests** (gates from `AGENTS.md`):
   - A token for session A is refused for a stream of session B.
   - A token past its expiry is refused.
   - Requests with a token are refused while `cast` is off.
   - Each test breaks one condition in the implementation and fails.

### SDK (`sdk`, published by the maintainer)

1. `common/capabilities.ts`: add `cast: t.Optional(t.Boolean())`. Optional, so older servers that do not send it stay valid, as the 1.4.0 changelog requires for additive fields. Consumers treat `undefined` as `false`.
2. `common/playback-sessions.ts` and `client/resources/playback-sessions.ts`: the cast URL response schema and a `createCastUrl(sessionId)` method.
3. Contract tests in `common/contracts.test.ts` and `common/feature-contracts.test.ts` for both additions.
4. Version: **1.5.0**. Do not bump it from code. The maintainer publishes, then the server and the clients bump `@reelvault/sdk`.

### Clients (`website`, `app`)

1. **Web client.** Load the Cast Sender SDK, show the button only when `capabilities.cast` is true, add a device picker, and control the remote playback from the player.
2. **Mobile app.** Use a native Google Cast module in an Expo dev build (`expo-dev-client` is already installed). Keep it behind the `PlayerEngine` abstraction, as `app/AGENTS.md` requires.
3. Both clients ship only after the server with the token endpoint is released, because the web UI is blocked by the contract check when the server is older (see the coordinated-update section above).

### Order

Server setting, capability and token endpoint, then the SDK change and its release, then the web client and the app.

### Acceptance

- Automated: the server tests in item 5 above, and the SDK contract tests, pass under the repository's Definition of Done.
- Manual, on a real Chromecast: a title plays from the web client and the app, pause, seek and stop work from the phone, and the button disappears when the toggle is off. This cannot be checked from the repository; report it as not verified until someone does it.

### Open decisions

- Default value of the `cast` toggle.
- Token lifetime and whether it is revoked when the session ends.
- Endpoint shape: a new `cast-url` endpoint (recommended) or a field on the existing session.

## 1.5.0 — LAN server discovery (built-in, toggle)

Clients on the same network find the server without typing an address. The server is core with a switch, not a plugin: it is small, most users want it from the start, and the app cannot do UDP through a plugin anyway. Because it answers unauthenticated probes on the LAN, it must be switchable off and must reveal as little as possible.

### Server (`reelvault`)

1. **Setting.** Add `discovery.enabled` (boolean) and `discovery.port` (integer) as system settings, in the same style as the `cast` and `trickplay` definitions. When the setting is off, the socket is not bound at all.
2. **Listener.** A small UDP listener started at boot, owned by `src/system/` (or a `src/modules/discovery/` folder if it grows). Checked: Bun 1.4.5 ships `Bun.udpSocket` (`node_modules/bun-types/bun.d.ts`), so no extra dependency is needed. It replies only to a fixed probe string. Use our own probe and reply, not Jellyfin's `Who is JellyfinServer?`, so both servers can run on one host without confusing each other.
3. **Reply.** JSON with `name`, `id`, the address the server is reachable on, `version` and `apiContractVersion`. No user data, no library data, no tokens. Anything other than the probe gets no reply.
4. **Rate limit** replies per source address, so the listener cannot be used to amplify traffic.
5. **Lifecycle.** Close the socket in the shutdown steps in `src/index.ts`, before the HTTP server closes.
6. **Docs.** Say that Docker bridge networking blocks broadcasts, and that the port must be published (`PORT/udp`) or host networking used.

### App (`app`)

1. Send the probe to the broadcast address on the configured port, collect replies for a short window, and list the servers found. Pick a native module that works with the Expo dev build (`expo-dev-client` is installed). Keep the manual address entry as the fallback.
2. Android TV follows the same code path when the TV build exists (`app/AGENTS.md`).

### SDK (`sdk`, published by the maintainer)

Add a `ServerDiscoveryReplySchema` in `common/` with the reply fields, so the app and tests type the reply from one place. It is additive, so this is part of the 1.5.0 minor release.

### Open decisions

- Default of `discovery.enabled`: on (recommended, it is the main point of the feature) or off for security-sensitive installs.
- Transport: UDP broadcast (simple, what the probe above describes) or mDNS (`_reelvault._tcp`, a standard, but more native work on both sides).
- Whether the reply includes `version`. Recommended: yes, so the app can warn about an incompatible server.

### Acceptance

- Automated: a test binds the listener on a test port and sends the probe over UDP; the reply has the literal fields above. A test with a different probe string gets no reply. A test with `discovery.enabled` off sees no socket.
- Manual: a phone on the same Wi-Fi lists the server without typing an address, and the server disappears from the list when the toggle is off.

## 1.5.0 — Push notifications for the phone app (TV stays in-app)

The app already shows server notifications in its notification centre, and while it is alive it turns
realtime `notification:created` events into local OS notifications. That stops when the app is killed.
The phone must receive important events while closed; Android TV has no notification shade and must
never register a device token. This is the missing server-side half of the 0.3.0 app notification
work.

### Decisions already taken

- **Phone only.** `app/AGENTS.md`: the TV build is the same codebase, but its UI has no notification
  surface. The app registers a push token only when `isTvBuild` is false.
- **Server-driven delivery.** The app cannot keep a WebSocket alive when the OS kills it. Push is the
  only reliable way to deliver `new_episode`, security and critical server notices to a closed app.
- **The existing notification policy is the source of truth.** Push is one more delivery channel next
  to realtime and the webhook. It must respect mute lists, disabled categories, quiet hours and digest
  windows already applied by `src/services/notifications/notification-delivery.policy.ts`. Critical
  notices still bypass user mute settings exactly as they do today.
- **Opt-in.** A device is registered only after the user grants notification permission in the app and
  the app explicitly registers. A server administrator can still disable push globally.

### Transport choice

Recommended: **Expo Push Service** as the first implementation. The app already uses
`expo-notifications`; the server only needs to POST to `https://exp.host/--/api/v2/push/send` with the
device's Expo push token. No FCM/APNs private key lives on the self-hosted server, and Expo handles
fan-out to FCM and APNs. Document clearly that notification text and tokens leave the home server for
Expo, Google and Apple.

Alternative for privacy-sensitive installs: direct FCM (Android) and APNs (iOS). This needs a Firebase
service account and an APNs key on every server, plus a separate token format per platform. Keep it as
a later option, not the default.

### Server (`reelvault`)

1. **Schema.** Add `push_devices` in the single `1.5.0_release` migration folder. Suggested columns:
   `id`, `userId`, `profileId` (nullable), `platform` (`android` | `ios`), `token`, `appVersion`,
   `deviceName`, `createdAt`, `lastSeenAt`, `lastFailureAt`, `failureCount`. A device token belongs to
   one account per server: unique `token`, and registration upserts the owner. Index `(profileId)` for
   profile-scoped delivery. Do not store secrets.
2. **Registration API.** Authenticated routes in `src/api/routes/v1/notifications.routes.ts`:
   `POST /notifications/devices` (upsert) and `DELETE /notifications/devices/:id` or
   `DELETE /notifications/devices?token=…`. Validate the Expo token format
   (`ExpoPushToken[...]` / `ExponentPushToken[...]`), cap devices per user (for example 10), and
   reject a profile that does not belong to the caller. The active profile in the request decides
   `profileId`; when the user switches profiles the app re-registers the same token with the new
   profile.
3. **Setting.** Add `notifications.pushEnabled` with default `true`. When off, registration returns a
   stable `notifications.push_disabled` error and delivery is skipped, so the app can show why nothing
   arrives instead of silently storing dead tokens.
4. **Delivery service.** Add `push-delivery.service.ts` next to the existing notification services.
   Call it after the notification is stored and after the existing delivery decision is applied, in
   the same place the realtime event and webhook fire. Skip dropped events; send the final digest or
   quiet-hours notification when that is what the policy delivers. Batch up to 100 messages per Expo
   request, cap the request timeout, and treat push as best-effort: one failed push never fails the
   notification.
5. **Targeting.** Notifications with `profileId` go only to devices registered for that profile;
   account-level notifications go to every device of the user. Never send a profile-scoped payload to
   a device registered to another profile. Include `notificationId`, `type` and `link` in `data` so the
   app can deep-link and de-duplicate against the realtime local notification.
6. **Token cleanup.** On Expo ticket errors `DeviceNotRegistered` or `InvalidCredentials`, delete or
   disable the row after a bounded number of failures. Record `lastFailureAt` and `failureCount` for
   diagnostics. Do not retry a permanently invalid token forever.
7. **Body text.** The stored title/message are stable i18n keys, while a push payload is displayed by
   the OS without the app translating it. Resolve the title/message into the profile's language
   before sending, or send a safe fallback. Do not send raw `notification.new_episode` to a lock
   screen.
8. **Tests.** Register a device; a second registration of the same token upserts; a token from another
   user cannot be claimed; profile-scoped notifications skip other profiles; muted categories and
   quiet hours produce no push; critical notices still push; a `DeviceNotRegistered` ticket removes the
   device; push disabled produces no HTTP call. Mock the transport, never the policy service.

### SDK (`sdk`, published by the maintainer)

1. `common/notification.types.ts`: `PushDeviceSchema`, `RegisterPushDeviceRequest` and
   `PushDeviceRegistration` (or equivalent names agreed in review).
2. `client/resources/notifications.ts`: `registerDevice(input)`,
   `unregisterDevice(id | token)` and, if needed, `listDevices()`.
3. Contract tests in `common/contracts.test.ts` and `client/feature-contracts.test.ts`.
4. Version **1.5.0**; the server, website and app bump `@reelvault/sdk` after it is published.

### App (`app`, already prepared in 0.3.0)

1. **Expo project config.** Add the Expo/EAS project id and Android `google-services.json` needed by
   `getExpoPushTokenAsync`; configure the APNs key for iOS. This is build-time configuration, not a
   runtime secret.
2. **Registration lifecycle.** After permission is granted, call `getExpoPushTokenAsync`, register the
   token with the active profile, re-register on profile switch, and unregister on logout. Subscribe
   to `addPushTokenListener` for token rollover.
3. **Dedupe.** When a push arrives, do not also show the local realtime notification for the same
   `notificationId`; the app already records delivered keys in `device-notification.delivered.*`.
4. **TV guard.** Keep registration behind `!isTvBuild`; the TV build must not request
   `POST_NOTIFICATIONS` or call any push API.
5. **Manual test.** A physical phone with the app killed receives a new-episode notification while the
   server is on the same LAN, tapping it opens the notification/detail screen, and the TV build has no
   token row.

### Docs and privacy

- Document that Expo Push Service is a cloud hop, what fields it sees, and how to turn push off.
- Add the push setup (project id, `google-services.json`, APNs key) to the app build docs.
- State that no push is sent to TV devices and that self-hosted servers never receive FCM/APNs private
  keys in the Expo Push Service implementation.

### Order

Server schema, registration API and push delivery (with mocked transport) → SDK release → app
registration/de-registration → manual phone test → docs. The web client does not need changes.

### Acceptance

- A closed phone app receives a `new_episode` push for the active profile; tapping it opens the right
  screen.
- A muted category, quiet hours or a digest window suppresses the push exactly as it suppresses
  realtime delivery.
- A critical server notice still reaches the device.
- The TV build never registers a token and never asks for notification permission.
- Invalid/expired tokens are removed after a bounded failure count.
- `format`, `lint`, `test` pass in the server, SDK and app repositories; the manual phone test is
  recorded as passed or not verified.

### Open decisions

- Expo Push Service vs direct FCM/APNs (recommended: Expo first).
- Whether a device can hold tokens for multiple profiles or must re-register on every switch
  (recommended: re-register).
- Whether push payloads carry translated text or generic fallback text.

## 1.5.0 — Quick start, deployment tiers, passkeys and playlists

Principle: the default path works with no DNS, no certificates, no port forwarding and no account beyond a password. Each advanced option is opt-in and visible only when it applies. Items are ordered by how many people they affect.

### 1. Quick start on the LAN (highest priority)

Someone who runs the server on a PC to stream to a TV for one evening must not hit a dead end.

1. **Cookies over plain HTTP.** `src/config/server/server.constants.ts` (`secureCookies`) and `src/integrations/better-auth/better-auth.config.ts` (`useSecureCookies`, `secure`) make cookies `Secure` in production unless `APP_SECURE=false`. Browsers do not store `Secure` cookies from `http://<LAN-IP>`, so login can loop without an error. Derive the flag from the request scheme or the configured public URL, not from the environment alone. Keep `Secure` whenever the request arrives over HTTPS.
   - **Acceptance:** a test logs in over HTTP and the next request carries the session; a test over HTTPS sets `Secure`.
   - **Checked in code (not on a device):** the native app is not affected. `app/src/client/session-controller.ts` stores the session under both the plain and the `__Secure-` cookie name and replays its own cookie jar as a `Cookie` header, and `app/src/client/cookie-jar.ts` does not filter on the `Secure` attribute. The problem is only in browsers, so the fix is server-side for the web UI. Still confirm on a device once the change lands.
2. **First-run screen.** When no public URL is set, show the LAN address and the discovery result. Do not show DNS or certificate steps.
3. **Run on a PC.** One documented path for starting the server on a desktop and opening it from a TV browser or the app. Put it in `docs/`, not in a new top-level folder.

### 2. Deployment tiers in the admin panel

Show the tier that matches the current configuration, and nothing else. Reuse the existing remote-access diagnostics (`sdk/common/remote-access.ts`, which already produces Caddy, Nginx and env snippets and check results). Do not add settings for this.

| Tier       | Who                                                     | Setup                                                            | Passkeys (deferred)                                |
| ---------- | ------------------------------------------------------- | ---------------------------------------------------------------- | -------------------------------------------------- |
| Quick      | one PC, a few evenings                                  | HTTP on the LAN, password                                        | hidden                                             |
| Home HTTPS | local DNS (Pi-hole) and a reverse proxy with a local CA | the CA must be installed on every device, so for technical users | web only                                           |
| Remote     | WireGuard and a domain                                  | the same hostname inside and outside (split DNS)                 | web and app, once the app has a domain association |

**Acceptance:** a diagnostics test for each tier returns the expected checks; a manual check on one real install per tier.

### 3. Passkeys — deferred, not in 1.5.0

**Why deferred:** accounts are already protected by a password and two-factor authentication. Passkeys add domain and HTTPS constraints that most installs cannot meet yet, so today they create more support problems than value. The design below stays for when remote access is common among users.

- **Dependency.** The better-auth config (`better-auth.config.ts`) loads only `admin`, `openAPI` and `twoFactor`. Check whether the passkey plugin is a separate package for better-auth 1.7.29 before adding it.
- **Password and 2FA stay.** A passkey is an extra sign-in method, never the only one. A user cannot remove the last sign-in method: refuse the removal while no password and no passkey remain.
- **Shown only when it can work.** The page must be a secure context and the public URL must have a stable hostname. On `http://<LAN-IP>` the option is hidden, not reported as an error.
- **rpID is part of the credential.** Store the rpID with each passkey. When the public URL changes, the admin panel warns that existing passkeys stop working for that address.
- **Recovery.** Backup codes already exist (`src/integrations/better-auth/backup-codes.reader.ts`). An administrator can reset a user who has lost both the passkey and the codes.
- **Migration.** Any new table goes into the single `1.5.0_release` migration folder (see `AGENTS.md`, "Schema and migrations").
- **Tests:** register then sign in; a passkey registered under another rpID is refused; password sign-in still works with passkeys present; the last sign-in method cannot be removed.

**Open decision:** passkey-only accounts. Recommended: not in 1.5.0.

### 4. Playlists (per profile)

- **Ownership.** A playlist belongs to a profile, not an account, because profiles already carry preferences and policies. Sharing between profiles is out of scope for 1.5.0.
- **Items reference titles, not files.** Store the metadata id (movie or episode) and its position. Pick the playable file when the item is played. An item with no playable file is returned with status `unavailable`; it is not dropped silently.
- **Profile policies apply on read.** Hidden items are removed from the list and the response carries a count of what was hidden. Nothing is copied from the catalogue.
- **Deleted titles.** Decide between a cascade and an `unavailable` item, and write the choice in the schema comment. Recommended: `unavailable`, so a rescanned library does not silently shorten a playlist.
- **Bounds.** Set a maximum number of playlists per profile and items per playlist. Recommended starting values: 100 and 500. Keep the list endpoint paged.
- **Watch state.** Reuse the existing progress and watched tables. Do not add a second progress store.
- **SDK.** `PlaylistSchema`, list, create, rename, delete, add, remove and reorder methods. Minor release.
- **Tests:** a hidden item is absent for a restricted profile and the count is correct; a missing file shows `unavailable`; reorder persists after reload; limits are enforced; a playlist delete leaves the titles in the library.

**Open decision:** smart playlists are later, on the same tables.

### Order

Quick start (item 1) first, because it fixes a real dead end. Then the tier view (item 2) and playlists (item 4). Passkeys (item 3) are deferred. Playlists go into the single `1.5.0_release` migration folder.

## SDK: `EnumFilterSchema` returns a deep type

- **Where:** SDK `common/contract/filters.ts`, `EnumFilterSchema`. The built declaration (`dist/common/contract/filters.d.mts`) returns `TUnion<TSchema[]> & TSchema & { static: Values[number] }`, because the implementation casts `t.Union(...)` to `TSchema[]`.
- **Effect:** `SearchResult.type` (`SearchResultTypeSchema`) becomes a deep type. Under TypeScript 6 this raises TS2589 ("Type instantiation is excessively deep") in the app's `src/app/(main)/search.tsx`.
- **Current workaround in the app (`ReelVault/app`):** `bun run typecheck` runs TypeScript 7.0.2 (the website's version) through the `typescript7` alias, which typechecks the app without TS2589. The main `typescript` package stays on 6.0.3, because Expo's config loader (`@expo/require-utils`) needs the TypeScript 6 transpile API. With TypeScript 7 as the main package, `expo config` fails and the Android Gradle build fails at `expo-constants:createDebugExpoConfig`.
- **Follow-up:** in the SDK repository, type the union from the literal tuple without the `TSchema[]` cast, publish, then bump `@reelvault/sdk` in the app and the website. After that the app's `typescript7` alias can be removed and `typecheck` can go back to `tsc`.
