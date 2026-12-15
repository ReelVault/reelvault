# TODO

Open work only. Shipped items are removed; `CHANGELOG.md` and `docs/` record what shipped.

This file is not the program scope: every item here was checked against the current code, and the
program master plan (outside this repository) is the source of truth for priorities and release
scope. If an item here contradicts the code, the code wins and the item should be deleted.

Before starting an item: read `AGENTS.md` in this repository (including its verification tiers)
and, for tests, `.claude/rules/testing.md`. The SDK (`@reelvault/sdk`) is a separate repository;
an SDK contract change is made and published there first, then `@reelvault/sdk` is bumped here
and in the website, app and plugin repositories. A behavior change gets a `CHANGELOG.md` entry
under the newest untagged heading.

---

## 1.7.0 — release blockers

- **Measure the Universal API on a real low-end TV.** Before/after: time to the first visible
  shelf, peak memory at start, and total bytes transferred; plus `bun run benchmark` for the new
  routes. A regression on slow Wi-Fi blocks the release. The payload of
  `GET /metadata?include=state` is already measured (see `docs/migration-1.7.md`,
  "Release conditions").
- **Finish progressive loading in the clients.** App details and home are progressive, but the
  app home still sends its shelf requests in parallel instead of loading the visible shelf first
  and the rest in the background. Verify the same for the website home and details screens.
- **Release step.** Publish SDK 1.7.0, then bump `@reelvault/sdk` in the server, website, app and
  plugin repositories. This is a human step; do not bump versions speculatively.

Not 1.7 work: `GET /me/playback-limits` and `GET /media-files/:id/segments` do not exist and are
deferred to 1.8.0 (see 1.8.0 below and `docs/migration-1.7.md`).

## 1.8.0

New features and capabilities. None of these block 1.7.0 (the server keeps 1.6 clients working
through the compat layer in 1.7.0 and 1.8.0 alike).

### Plugin platform

- **Thread `AbortSignal` through every plugin invocation API** (breaking). Host timeouts race a
  plugin's promise but never cancel its work. Add a readonly `signal` to the hook, event, access,
  operation, route and provider contexts that lack one. Done when a hanging hook/access/provider
  test shows the underlying fetch or spawn actually aborting.
- **Split the `eventHandler` god-capability.** One capability currently gates every hook plus all
  realtime sends, including auth hooks that can set `role: "admin"` and broadcasts to arbitrary
  ids. Split it into an observe capability, `hookMutate` per hook group (auth hooks separate from
  metadata/library hooks), and a `realtimeSend` capability.
- **Add a `notificationBroadcast` capability.** Plain `host.notifications.create` stays limited to
  the own user; sending to arbitrary recipients or `createForAdmins` requires the new capability.
  Document `link` as internal absolute paths only and `type` as plugin-prefixed.
- **Manifest v2 consent and compat range.** Require `apiVersion: 2` with reasoned `permissions`,
  `hosts` for `httpFetch` users and `quotas` (or a documented server default); remove the v1
  auto-grant and the `"legacy"` grant status. Define the supported compat range (current plus
  previous) so the host does not refuse a manifest it claims to support. Blocked on the signing
  decision below only for the signing fields.
- **Pinned signing keys and signatures in the catalog schemas.** Add a pinned publisher
  key/fingerprint to the repository schemas and a signature field to catalog entries; redefine
  `signature` as a verified Ed25519 signature over the canonical package checksum. Blocked on the
  signing-key decision below.
- **Sandbox plugin UI behind a serializable bridge (protocol v3).** Replace live-object custom
  element mounting with a sandboxed iframe and postMessage envelopes (origin plus a per-surface
  token); bump `PLUGIN_UI_PROTOCOL_VERSION` and fail closed on mismatch.
- **Add `maxResponseBytes` to the plugin fetch type.** Export a
  `PluginFetchInit extends RequestInit { maxResponseBytes?: number }`; the host enforces a
  streaming cap (5 MiB by default) instead of letting consumers buffer unbounded bodies.
- **Export the shared plugin guards and UI detach helper.** Publish tested `isRecord` and
  `isStringArray` guards from `@reelvault/sdk/plugin` and the fire-and-forget `detach` helper from
  `@reelvault/sdk/ui`, so plugins can delete their local copies.
- **Remove caller-supplied `redirectUri` from the plugin-auth SDK contract.** The host already
  builds the callback URI itself on a trusted origin; drop the field from the begin/complete
  inputs and state the trusted-origin rule in the types.
- **Narrow the declarative schema's mount/navigation actions.** `onMount` accepts data-load/refresh
  actions only (no `navigate`, external opens, `toast`, `openDialog` or `delete`); document
  `navigate.to` as an internal single-slash path and `embed.src` as a host-validated URL.

### Playback

- **Extend the playback capability schema and report decoder failures.** Accept per-client maxima
  (`maxWidth`/`maxHeight`/`maxFrameRate`, `maxAudioChannels`), an `av1-10bit` video key,
  `dolbyVisionProfiles`, and `h264-10bit`/`h264-high10` in session creation; add per-codec
  resolution/frame-rate/bit-depth to `ClientCapabilities`; accept a decoder-failure report
  (`excludedCodecs` or `previousFailure: { codec, reason }`) so the server logs the mismatch
  instead of re-recommending the codec. Land the session and client shapes together.
- **Add the deferred playback routes.** `GET /me/playback-limits` (effective playback
  preferences and session limits for the caller) and `GET /media-files/:id/segments` (segment
  decisions for a media file). Deferred from 1.7.0; see `docs/migration-1.7.md`.

### Media, images and downloads

- **Image endpoint: `fit=cover`, exact sizes, AVIF.** Support exact sizes with an explicit pixel
  ratio, `fit=cover`, and AVIF/format negotiation on `GET /v1/images/:id`.
- **Bulk metadata image refresh.** The website refreshes artwork one title at a time; add the
  matching bulk route for metadata (people, episodes and media files already have one) and call
  it once from the client.
- **Download over Wi-Fi only.** Bring back the website control with a real server transfer
  policy: the server exposes whether transfers may run on the current connection, the download
  queue honours it, and the website/app preference drives it.

### Other

- **Replace the `read_only`/`full` API-key scopes with explicit scopes** (breaking), e.g.
  `catalog.read` and `admin.read` excluding sensitive admin GETs by default. Decide the one-release
  mapping for existing keys.
- **Sorting and letters for the remaining languages.** The sort key folds Latin-script accents;
  Greek, Cyrillic, Hebrew, Arabic and CJK titles still sort by character code, and browse-by-letter
  folds only Polish. Check search, `LIKE` filters and the `#` bucket per language (Czech, Slovak,
  German ä/ö/ü/ß, French, Spanish ñ, Nordic å/ø/æ, Turkish İ/ı, Greek, Cyrillic, Hebrew, Arabic,
  CJK) with a seeded title per language and expected order from that language's own rule.
- **Cast gaps (web).** Honour `expiresAt` so a longer cast does not fail on the TV, send the
  poster (needs the image decision below), clear the cast overlay when the server ends the
  session, make lock-screen media-session controls follow the cast session, and end the cast when
  leaving the player.
- **Cast in the mobile app.** A native Google Cast module in the Expo dev build, behind the
  `PlayerEngine` abstraction, passing the device's codecs in session creation. Device check is in
  "Manual device checks" below.

## Needs a decision (not scheduled)

- **Images by id.** `GET /v1/images/:id` answers without a session, so rating-hidden artwork is
  readable by anyone who knows the id. Decide signed URLs vs cookie-checked URLs; this also
  decides whether the cast receiver can get a poster.
- **Passkeys.** Deferred: accounts already have a password and two-factor authentication, and
  passkeys need a stable HTTPS hostname most installs lack. If revisited, design: extra method
  never the only one, hidden on `http://<LAN-IP>`, rpID stored per passkey, backup codes and an
  administrator reset, any new table in the single unreleased migration folder. Passkey-only
  accounts are out.
- **Signing key ownership.** Signed update/plugin archives and catalog signing need who holds the
  key and how CI signs, before any code. The server would ship only the public key and refuse
  unsigned archives after a transition release.
- **VAAPI cooldown rule.** The software fallback after a hardware-encoder failure is per session,
  so every new session retries the failing hardware encoder first. Decide from a real VAAPI log
  whether to add a process-wide cooldown; a failure caused by one bad file must not switch
  hardware off for everyone. Implementation, if decided, is 1.8.0 work.
- **SDK client generator.** The SDK client is hand-written and follows `operationId` (kept in step
  by `tests/api/routes.contract.test.ts`). Decide whether a generated client lands in 1.7.0 or
  1.8.0, and whether the generated artifact is versioned in the SDK repository.
- **`rollback-all`.** Mirror `install-all` for rollback only if a real need appears; the
  single-component rollbacks exist.

## Manual device checks

Checks that need real hardware or a real install; none can be settled in CI.

- **TV Universal API measurement** (see the 1.7.0 blocker above): first visible shelf and peak
  memory on the low-end TV box.
- **Cast on a real Chromecast (web).** A title plays from the web player; pause, seek and stop
  work from the page; the position is saved while casting; the button disappears when the toggle
  is off. If the Cast framework needs more CSP sources (`connect-src`, `frame-src`), add them in
  `src/api/middleware/security/security-headers.utils.ts` while casting is on. The sender only
  runs on HTTPS or localhost, so it stays hidden on `http://<LAN-IP>`.
- **Cast in the mobile app.** Manual check on a real Chromecast once the native module exists.
- **Discovery.** A phone on the same Wi-Fi lists the server without a typed address, and the
  server disappears from the list when `discovery.enabled` is off (see `docs/lan-access.md`).
- **Push.** A physical phone with the app killed receives a `new_episode` push for the active
  profile, tapping it opens the right screen, and the TV build has no token row (see
  `docs/push-notifications.md`).
- **Deployment tiers.** One real install per tier (Quick, Home HTTPS, Remote).
- **NVENC on a real GPU and HDR through the server** (only VAAPI and bare ffmpeg were tested).
- **Database upgrade.** Upgrade a copy of a real 1.6.x production database with the backup step
  and read the migration log.
