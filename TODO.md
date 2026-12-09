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

## 1.6.0 — Security items that wait for a decision

### Signed update and plugin archives

Update and plugin archives are verified by a checksum taken from the same manifest that names them. Publish a detached signature and verify it against a key shipped with the server. This needs the project's signing key (who holds it, how CI signs) before any code: the server would only ship the public key and refuse an unsigned archive after a transition release.

## 1.6.1 — Sorting and letters for every language

- **Title sort puts accented first letters after Z.** SQLite's `NOCASE` and the plain `title` column compare bytes, so `Łowca androidów`, `Śnieg` and `Żniwa` land after `Zwierzogród` in `sortBy=title` and `sortBy=sortTitle`. Browse by letter already folds the Polish letters (`metadata-filters.utils.ts`, `buildStartsWithFilter`), but the sort does not. A fix means one folded sort key used by the ORDER BY, the keyset cursor value (`keyset-page.utils.ts`, `cursorFromRowFor`) and the roughly ten title indexes in `metadata.schema.ts` (new migration, since 1.6.0 shipped). Decide between an expression index with a `REPLACE` chain and a stored sort-key column filled by the writers.
- **Check every language with non-ASCII characters.** Sorting, browse by letter, search (FTS tokenizer and prefix match), `LIKE` filters and the `#` bucket for Czech, Slovak, German (ä ö ü ß), French, Spanish (ñ), Nordic (å ø æ), Turkish (İ ı), Greek, Cyrillic, Hebrew, Arabic and CJK titles. Seed a title per language and write the expected order from that language's own rule. Browse by letter only folds Polish today; `#` collects every other accented or non-Latin first letter.
- **Full file paths reach every signed-in user.** `filePath` is returned to non-admins by the media-file, details, playback-session and subtitle responses; the web UI shows it on purpose (copy path, duplicate-folder grouping). Add a setting such as "hide file paths from non-admins" and redact in each of those responses (and the UI copy action), or return the file name only.
- **Session release on tab close.** The player does not release its playback session on `pagehide`; the slot frees after `stream.inactivityTimeoutMs` (90 s). Send a keepalive `DELETE` on `pagehide` when the page is really leaving, so the 3-stream limit does not block the next title.
- **Defence in depth for ffmpeg inputs.** The core ffmpeg and ffprobe calls set no `-protocol_whitelist` (plugins do). Add `file,crypto` for library files and confirm transcoding still works; the scanner only accepts known video extensions, so the risk is low today.
- **Images are public by id.** `GET /v1/images/:id` answers without a session (UUIDs, needed for `<img>`), so avatars and posters are readable by anyone who knows the id. Decide whether a signed or cookie-checked URL is worth it.

## 1.6.0 — Checks before the release (not done)

- Upgrade a copy of a real 1.5.x production database with the backup step and read the migration log.
- Build the website for production, serve it from the server and check sign-in, playback and a poster upload.
- NVENC on a real GPU and HDR through the server (only VAAPI and bare ffmpeg were tested).
- After release, read the logs for `Event loop was blocked` entries.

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
