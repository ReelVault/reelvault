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

## Plugin hooks: follow-ups

The hook points and events of TODO part 2 shipped in 1.6.0 (see the CHANGELOG and the plugin guide on reelvault.org). Gaps left on purpose or found while wiring them:

- `beforeUserLogin` does not run on the quick-connect authorize/check path (only on redeem), and the first step of a two-factor sign-in does not run it (the TOTP completion does).
- The profile created automatically with a new account does not run `beforeProfileCreate`.
- An administrator setting another user's password publishes no event.
- `download.failed` is published from `finalizeDownload()` only, not when the source file is missing before the run starts.
- `watchlist.changed` for `clear()` carries an empty `metadataIds` list.

## 1.6.0 — Security items that wait for a decision

### Signed update and plugin archives

Update and plugin archives are verified by a checksum taken from the same manifest that names them. Publish a detached signature and verify it against a key shipped with the server. Needs the project's signing key (who holds it, how CI signs) before any code: the server would only ship the public key and refuse an unsigned archive after a transition release.

### Discovery replies: smaller unsolicited reply

A global reply budget shipped in 1.6.0. Shrinking the unsolicited reply is not done: the app's parser (`app/src/features/discovery/lan-discovery.ts`) requires `name`, `id`, `address`, `version` and `apiContractVersion`, so a smaller reply needs an SDK and app change together.

## 1.5.1 — finish the coordinated server and web update

- **`rollback-all`.** Mirror `install-all` for rollback (`POST /v1/admin/update/rollback-all/preview` and `/rollback-all`, same confirmation rules) only if a real need appears; the single-component rollbacks still exist.

## 1.5.1 — Chromecast: what is left

The server side (the `cast` setting, the cast link, the receiver stream routes, the Cast sender script in the web UI's CSP while casting is on, CORS for the receiver) and the web player's Cast button shipped in 1.5.1. Not verified on a real Chromecast. The sender only runs on HTTPS or localhost, so it stays hidden on `http://<LAN-IP>`.

- **Check on a real device (web).** A title plays from the web player; pause, seek and stop work from the page; the position is saved while casting; the button disappears when the toggle is off. If the Cast framework needs more CSP sources (`connect-src`, `frame-src`), add them in `src/api/middleware/security-headers.utils.ts` while casting is on.
- **Web gaps.** The cast link lasts about four hours and `expiresAt` is ignored, so a longer cast fails on the TV; the poster is not sent (there is no cookie-less image URL); the cast overlay stays if the server ends the playback session while casting; lock-screen media-session controls still act on the local element; leaving the player ends the cast.
- **Mobile app (`app`).** A native Google Cast module in the Expo dev build, behind the `PlayerEngine` abstraction (`app/AGENTS.md`). Pass the device's codecs in `CreatePlaybackSession.videoCodecs` and `audioCodecs`. Manual check on a real Chromecast.

## 1.5.1 — Discovery and push: manual checks

The discovery and push docs shipped in 1.6.0 (`docs/lan-access.md`, `docs/push-notifications.md`).

- **Discovery manual check.** A phone on the same Wi-Fi lists the server without a typed address, and the server disappears from the list when `discovery.enabled` is off. Not verified on a device.
- **Push manual check.** A physical phone with the app killed receives a `new_episode` push for the active profile, tapping it opens the right screen, and the TV build has no token row. Not verified.

## 1.5.1 — Quick start and deployment tiers: what is left

The first-run LAN addresses, the "run on a PC" path (`docs/lan-access.md`) and the deployment tier in the remote-access diagnostics shipped in 1.6.0.

- **Manual check per tier** on one real install each (Quick, Home HTTPS, Remote).
- **Passkeys — deferred.** Accounts already have a password and two-factor authentication; passkeys need a stable HTTPS hostname that most installs lack. Design when revisited: the better-auth passkey plugin (check it exists for the installed version), an extra method never the only one, hidden on `http://<LAN-IP>`, the rpID stored with each passkey, backup codes and an administrator reset for recovery, and any new table in the single unreleased migration folder. Passkey-only accounts are out.

## App: drop the TypeScript 7 alias after the SDK 1.6.0 publish

SDK 1.6.0 types `EnumFilterSchema` from the literal tuple, so the app typechecks with its own TypeScript 6 (checked against the unreleased build). Once `@reelvault/sdk` 1.6.0 is installed in the app, remove the `typescript7` alias and point `typecheck` back at `tsc`.
