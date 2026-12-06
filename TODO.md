# TODO

Work that is still open. Items that shipped are removed; the CHANGELOG and `docs/` record what shipped.
Every item is written so that someone who has not seen the earlier reviews — a person or an AI agent — can pick it up without asking.

Before you start any item:

- Read `AGENTS.md` (architecture, layer rules, test gates, Definition of Done) and, for tests,
  `.claude/rules/testing.md`. The Definition of Done is `bun run format`, `bun run lint`, `bun run test`.
- The SDK (`@reelvault/sdk`) is a separate repository: https://github.com/ReelVault/sdk. The items in part 1 change it or the shape of returned data, so they wait for a release that bumps the SDK.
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

## Part 2 — Plugin hook points

Goal: a plugin can observe and influence almost everything the server does — change
recommendation scores, refuse a login outside allowed hours, require an invitation code to register,
add providers, rewrite notifications. The infrastructure exists (three hooks, the event bus, the access bus); this part lists what to add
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

Done. `PluginHookBus.run` turns a `PluginHookRejection` into a forbidden `DomainError` with the code `plugin.hook_rejected` (`src/system/extensions/plugin.hooks.ts`), so a hook that can refuse may be added.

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

## 1.5.1 — finish the coordinated server and web update

The combined `install-all` update, the directional contract comparison (`contractCompatibility`), the escape action on the mismatch screen, the startup warning and the recovery runbook (`docs/update-recovery.md`) shipped in 1.5.0. What remains:

- **Release-time version alignment gate (server and website CI).** In `.github/workflows/release.yml` of this repository and of `website/`, for a tag `vX.Y.Z` assert that the server's `API_CONTRACT_VERSION`, the website's `VITE_API_CONTRACT_VERSION` build value, the SDK version both repositories pin and the generated `web/version.json` all resolve to `X.Y.Z`, or to an explicitly declared compatible pair. Fail the release on drift; never auto-correct versions. **Acceptance:** a CI test with deliberately mismatched constants fails the gate and one with matching constants passes.
- **One source for `minServerVersion`.** Publish it in the web release manifest from the same source of truth as the contract check, so `src/services/updates/install/preconditions.guard.ts` and `ApiContractProvider` cannot disagree.
- **`rollback-all`.** Mirror `install-all` for rollback (`POST /v1/admin/update/rollback-all/preview` and `/rollback-all`, same confirmation rules) only if a real need appears; the single-component rollbacks still exist.

## 1.5.1 — Chromecast: what is left

The server side (the `cast` setting, the cast link, the receiver stream routes, the Cast sender script in the web UI's CSP while casting is on, CORS for the receiver) and the web player's Cast button shipped in 1.5.1. Not verified on a real Chromecast. The sender only runs on HTTPS or localhost, so it stays hidden on `http://<LAN-IP>`.

- **Check on a real device (web).** A title plays from the web player; pause, seek and stop work from the page; the position is saved while casting; the button disappears when the toggle is off. If the Cast framework needs more CSP sources (`connect-src`, `frame-src`), add them in `src/api/middleware/security-headers.utils.ts` while casting is on.
- **Web gaps.** The cast link lasts about four hours and `expiresAt` is ignored, so a longer cast fails on the TV; the poster is not sent (there is no cookie-less image URL); the cast overlay stays if the server ends the playback session while casting; lock-screen media-session controls still act on the local element; leaving the player ends the cast.
- **Mobile app (`app`).** A native Google Cast module in the Expo dev build, behind the `PlayerEngine` abstraction (`app/AGENTS.md`). Pass the device's codecs in `CreatePlaybackSession.videoCodecs` and `audioCodecs`. Manual check on a real Chromecast.

## 1.5.1 — Discovery and push: what is left

Server discovery (`src/system/discovery.service.ts`, SDK `common/discovery.ts`, the app's `features/discovery`) and server-side push (`push_devices`, registration routes, `push-delivery.service.ts`) shipped in 1.5.0.

- **Discovery manual check.** A phone on the same Wi-Fi lists the server without a typed address, and the server disappears from the list when `discovery.enabled` is off. Not verified on a device.
- **Discovery docs.** Say that Docker bridge networking blocks broadcasts and that `PORT/udp` must be published or host networking used.
- **Push docs and privacy.** Document that Expo Push Service is a cloud hop, which fields it sees and how to turn push off (`notifications.pushEnabled`); say that no push goes to TV devices and that the server never holds FCM or APNs keys. Add the push setup (Expo project id, `google-services.json`, APNs key) to the app build docs.
- **Push manual check.** A physical phone with the app killed receives a `new_episode` push for the active profile, tapping it opens the right screen, and the TV build has no token row. Not verified.

## 1.5.1 — Quick start and deployment tiers

Principle: the default path works with no DNS, no certificates, no port forwarding and no account beyond a password. Cookies over plain HTTP shipped in 1.5.0 (confirm on a device once).

1. **First-run screen.** When no public URL is set, show the LAN address and the discovery result. Do not show DNS or certificate steps.
2. **Run on a PC.** One documented path for starting the server on a desktop and opening it from a TV browser or the app, in `docs/`.
3. **Deployment tiers in the admin panel.** Show the tier that matches the current configuration and nothing else, reusing the remote-access diagnostics (`sdk/common/remote-access.ts`): _Quick_ (one PC, HTTP on the LAN), _Home HTTPS_ (local DNS and a reverse proxy with a local CA) and _Remote_ (WireGuard and a domain, the same hostname inside and outside). No new settings. **Acceptance:** a diagnostics test per tier returns the expected checks; a manual check on one real install per tier.
4. **Passkeys — deferred.** Accounts already have a password and two-factor authentication; passkeys need a stable HTTPS hostname that most installs lack. Design when revisited: the better-auth passkey plugin (check it exists for the installed version), an extra method never the only one, hidden on `http://<LAN-IP>`, the rpID stored with each passkey, backup codes and an administrator reset for recovery, and any new table in the single unreleased migration folder. Passkey-only accounts are out.

## 1.5.1 — Playlists: follow-ups

Playlists (server routes, SDK client and the web UI: a Playlists page, an add-to-playlist menu on movies and an action in the episode menu) shipped in 1.5.0 (the web UI in 1.5.1). Smart playlists are later, on the same tables. What remains:

- **Duplicate titles in one playlist (needs a migration).** `playlist_items` has a unique index on `(playlist_id, position)` only (`src/integrations/drizzle-orm/schemas/playlist-items.schema.ts`). Nothing stops the same `metadata_id` being added to a playlist twice, from the web UI, the app or a direct API call, and the UI does not check either. Decide first: refuse the second add with a 409 (recommended, with a stable code such as `playlists.item_duplicate`), or allow repeats on purpose. If refused: add `uniqueIndex(...).on(t.playlistId, t.metadataId)`, and handle the rows that already repeat — the migration must not fail on them, so remove or merge the later duplicates first. 1.5.0 is tagged, so this goes into a new `<next-version>_release` folder through `bun run db:generate --name "<version>_release"`, never a hand-written file (`AGENTS.md`, "Schema and migrations"). Then map the unique violation to the 409 in `playlist-items.service.ts`, show it in the web UI's add menu, and add an SDK/CHANGELOG note. **Acceptance:** adding the same title twice returns 409 and leaves one item; the migration applied to a database that already holds a duplicate leaves one row.
- **Navigation entry needs `playlists` in the server's route ids.** Added to `PLAYBACK_ROUTE_IDS` in `src/services/auth/permission.service.ts` for 1.5.1 (CHANGELOG entry written); a 1.5.0 server does not list it, so the web UI's entry stays hidden there and the page works by address only.
- **Web `node_modules` SDK copy.** `website/node_modules/@reelvault/sdk/package.json` still says 1.4.0 while its `dist` is the 1.5.0 build. Refresh the copy when the SDK is next installed.

## SDK: `EnumFilterSchema` returns a deep type

- **Where:** SDK `common/contract/filters.ts`, `EnumFilterSchema`. The built declaration (`dist/common/contract/filters.d.mts`) returns `TUnion<TSchema[]> & TSchema & { static: Values[number] }`, because the implementation casts `t.Union(...)` to `TSchema[]`.
- **Effect:** `SearchResult.type` (`SearchResultTypeSchema`) becomes a deep type. Under TypeScript 6 this raises TS2589 ("Type instantiation is excessively deep") in the app's `src/app/(main)/search.tsx`.
- **Current workaround in the app (`ReelVault/app`):** `bun run typecheck` runs TypeScript 7.0.2 (the website's version) through the `typescript7` alias, which typechecks the app without TS2589. The main `typescript` package stays on 6.0.3, because Expo's config loader (`@expo/require-utils`) needs the TypeScript 6 transpile API. With TypeScript 7 as the main package, `expo config` fails and the Android Gradle build fails at `expo-constants:createDebugExpoConfig`.
- **Follow-up:** in the SDK repository, type the union from the literal tuple without the `TSchema[]` cast, publish, then bump `@reelvault/sdk` in the app and the website. After that the app's `typescript7` alias can be removed and `typecheck` can go back to `tsc`.

## 1.6.0 — Security hardening that changes behavior

Found in the 1.5.1 security audit. Each item is a new option or a contract change, so it waits for 1.6.0. Nothing here is a regression of shipped behavior.

### Host header allow-list (opt-in)

**Problem:** the server never validates the `Host` header, so a DNS-rebinding page can reach a LAN instance under an attacker-controlled name. CORS cannot stop this because the request is same-origin to the browser.
**Do:** add `network.allowedHosts` (list, default empty = off). When set, a request whose `Host` is not an IP literal, `localhost`, the `APP_PUBLIC_URL` host or a listed host gets 421. Installs behind a local DNS name (Pi-hole + nginx proxy manager) and tunnels must be able to list their names, so default stays off and the setup wizard / `doctor` should suggest the detected host. Test with `Host` spoofing through `app.handle`.

### CORS: stop trusting local-network origins with credentials by default

**Where:** `isOriginAllowed` in `src/utils/origin-trust.utils.ts` (`network.trustLocalNetworks`, default `true`).
**Do:** switch the default to `false` once `network.allowedHosts` exists and same-origin requests are always accepted; document the migration in the CHANGELOG.

### Refuse first-run setup from a non-local address

**Where:** first-run setup (`src/services/auth/setup/first-run-setup.service.ts`); `SETUP_TOKEN_ENABLED` defaults to `false`.
**Do:** without a setup token, accept the first administrator only from a loopback or private address, or print a one-time token on first boot. Do not log the token in clear text.

### Confine plugin ffmpeg inputs

**Where:** `src/plugins/capabilities/ffmpeg/analyse-args.hardener.ts`. Outputs are confined; `-i` inputs may point at any local file. Restrict them to library paths and the managed directories, and make unknown flags an error instead of guessing which options take a value.

### Plugin identity provider contract: verified e-mail

**Where:** `PluginAuthResult` in `@reelvault/sdk/plugin` and `resolveUser` in `src/services/auth/plugin-auth.service.ts`. A provider's e-mail links to the local account with that address, and a role claim can promote to administrator. Add `emailVerified` to the SDK result, link by e-mail only when it is true, and require an explicit administrator opt-in for role promotion.

### Signed update and plugin archives

Update and plugin archives are verified by a checksum taken from the same manifest that names them. Publish a detached signature and verify it against a key shipped with the server. Part of the 1.4.0 plugin rebuild (see the isolation notes there).

### Login lockout that cannot be used against the account owner

**Where:** per-account limiter in `src/services/auth/auth.service.ts`. Five wrong passwords from anywhere lock the real owner out. Count failures per account and client address together, and keep a global per-account ceiling much higher.

### Quick connect: show who is asking

**Where:** `src/services/auth/quick-connect.service.ts`. The anonymous initiator gets a code and a poll secret; whoever authorizes the code hands that secret a full session, with no sign of which device asked. A user talked into typing a stranger's code signs the stranger in.
**Do:** store the initiating device's user agent, network and time at initiate, show them on the authorize screen with an explicit confirmation, and refuse `check` from a different network than `initiate` unless the authorizer approved it. Needs a web UI change and an SDK field.

### Plugin provider HTTP: same gate as `host.http`

**Where:** `providerHttp` in `src/plugins/lifecycle/host/plugin.scope.ts` fetches any public host without the `httpFetch` capability or the manifest's declared hosts. Route it through the checks `buildHttpCapability` applies. Part of the plugin trust rework (1.4.0 notes).

### Discovery replies: a global budget

**Where:** `src/system/discovery.service.ts`. Replies are limited per source address only; many spoofed LAN sources each get one. Add a global reply bucket and shrink the unsolicited reply. The test needs a way to vary the sender address (an injectable source in `answer`).

### Rate limits for the routes that only have the global budget

About 195 routes (uploads, session creation, listings) rely on the per-address global budget alone. Give each write route and each upload route its own `routeLimit`, the way profile switch and playback commands have one.

### Admin checks that read the role only

`src/services/plugins/plugin-route-dispatch.service.ts` and the realtime `isAdmin` flag in `src/api/routes/v1/events.routes.ts` look at the account role and ignore a profile whose policy locks switching, so such a profile still receives admin-only events and plugin routes. Apply the `auth.admin_profile_restricted` rule there too.

### Subtitle list and rating limits

`GET /v1/subtitles` lists subtitles of every title, so a restricted profile can enumerate media-file ids it cannot open. Filter the page through the profile's rating limit with a join, not after pagination.

### SDK: the library type in a media file response omits `local_videos`

**Where:** `@reelvault/sdk/common`, the media-file schema's embedded `library.type` is `movies | tv_shows`, while the library schema and the database also allow `local_videos`. `GET /v1/media-files` answers 500 when a media file belongs to a `local_videos` library, because response validation rejects the value. Fix it in the SDK repository (add the literal), publish, then bump `@reelvault/sdk` here.
