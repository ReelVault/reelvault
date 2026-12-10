# Security: threat model and controls

This guide describes the controls **present in the current server tree** and the gaps that remain for 1.4.0. It is not a certificate: a control listed here still needs its negative test in `tests/security/`. Paths are relative to the `reelvault/` repo root. Program targets come from the master plan §8 and Appendix C.9/C.2/C.10; the plan is supplied by the operator, not stored here. For the error contract see `query-contract.md`; for trust tiers see `plugin-platform.md` and `adr/0009-plugin-runtime.md`.

## Threat model

| Actor                          | What it can try                                                       | Primary control today                                                       | Status                              |
| ------------------------------ | --------------------------------------------------------------------- | --------------------------------------------------------------------------- | ----------------------------------- |
| Anonymous                      | reach setup, probe routes, exhaust budgets                            | setup token option, rate limits, public-route allowlist                     | Partial (setup token is opt-in)     |
| User                           | read another profile's state, escalate role, reuse a banned cookie    | profile ownership checks, PIN unlock, ban check in cookie/API-key resolver  | Present                             |
| Admin                          | destructive operations, plugin install, restore during active streams | permission guards, action reasons, restore preconditions                    | Present; audit is best-effort       |
| API key holder                 | use a scoped key for writes or forbidden resources                    | sha256-hashed keys, expiry, rotation, `read_only` scope                     | Partial (no resource/action scopes) |
| Plugin (in-process)            | call `host.*`, reach globals, read secrets, make network calls        | capability gate on `host.*`, SSRF-guarded plugin fetch, storage namespacing | Partial — admin-equivalent          |
| Provider / webhook destination | SSRF, redirect abuse, oversized or forged payloads                    | `guardedFetch` with pinned public IP and per-hop checks                     | Partial (no outbound HMAC signing)  |

## Authentication, sessions and profiles

- **Present:** Better Auth issues a signed `<sessionToken>.<signature>` cookie with `HttpOnly`, `SameSite` and conditional `Secure` attributes (`src/integrations/better-auth/better-auth.session.ts`). The session resolver reads the database with `disableCookieCache: true` and memoizes for 5 s, so a cached cookie cannot keep a revoked session, demoted role or password reset alive (`src/services/auth/session-resolver.service.ts`, `src/integrations/better-auth/better-auth.session-cache.ts`).
- **Present:** a ban without expiry holds indefinitely; a timed ban ends at its expiry. `fromSessionCookie` and `fromApiKey` both refuse a blocked account, closing the "banned user with a valid cookie" path. Two-factor auth and backup codes are in the Better Auth integration (`src/integrations/better-auth/backup-codes.reader.ts`).
- **Present:** profile selection is ownership-checked (`rawProfile?.userId === userId`); a PIN-protected profile resolves to no profile without a valid signed unlock token, including for API keys. Unlock tokens are HMAC-signed with the server secret (`src/utils/profile-unlock.utils.ts`).
- **Present:** `revokeUserSessions`, `revokeUserSession` and `revokeOtherUserSessions` delete session rows, invalidate the session cache and close live sockets in that order, and remove the affected accounts' push devices in the same step (`src/services/auth/session-revocation.service.ts`). "Sign out other sessions" ends sessions through `revokeOtherUserSessions`. A password change lets Better Auth end every session of the account and open one for the caller; `endSessionsAfterPasswordChange` then runs the same cache, socket and push-device cleanup for the sessions it ended, sparing the caller's own socket. Cache invalidation is part of revocation, not a later best-effort step.
- **Present:** a cast link is a bearer credential for one playback session, carried in the path because a cast receiver sends no cookie. It is HMAC-signed with a key derived from the server secret, expires after four hours, and is refused while the `cast.enabled` setting is off. Every request checks that the session is still live, and each playlist fetch re-checks the minting account's stream access. Request logs and problem responses replace the link with `:link` (`src/modules/streaming/cast/cast-token.utils.ts`).
- **Present:** without a setup token (`SETUP_TOKEN_ENABLED`, default `false`), the first administrator can only be created from a loopback client address, resolved by the trusted-proxy rules; any other client — including a private-network (LAN) peer — is refused with `setup.remote_not_allowed` (`src/services/auth/setup/first-run-setup.service.ts`). With the token enabled, the token is the credential and the address is not checked.
- **Gap:** boot logs a warning when setup is pending on a public bind without a token (`src/index.ts`), but does not refuse to start. Enable the setup token before a server is reachable from outside its machine, or to complete setup from another device.
- **Gap:** the master plan's device/quick-connect flow and a session revocation that also invalidates the realtime `isAdmin` snapshot are targets, not verified behaviour of every path.

## Origin, CSRF and transport

- **Present:** auth, setup and two-factor routes call `assertAuthRequestOrigin` before registering routes; the auth middleware applies the same check to cookie-bearing state-changing requests, including sibling-subdomain form posts that `SameSite` alone would allow (`src/api/middleware/auth-origin.guard.ts`, `src/api/middleware/auth.middleware.ts`).
- **Present:** WebSocket upgrades are validated separately with `assertWebSocketRequestOrigin`: a `sec-fetch-site: cross-site` upgrade or a present, untrusted Origin is refused; the broad CORS suffix trust is deliberately not used there (`src/api/routes/v1/events.routes.ts`).
- **Present:** `isOriginAllowed` is the shared origin check for CORS and trusted origins: loopback and explicit allowlist entries are trusted, private-IP and `.lan`/`.local` origins only while `network.trustLocalNetworks` is on (default off), and an origin equal to the request's own origin is accepted only when the request host is loopback, a local-network host, the `APP_PUBLIC_URL` host or a name in `network.allowedHosts` — Host and Origin agreeing on an unconfigured public name is not enough (`src/utils/origin-trust.utils.ts`). A machine API key is a bearer credential, so a missing Origin is allowed; a present one must still be trusted.
- **Present:** `network.allowedHosts` is an opt-in Host allow-list against DNS rebinding. When it has entries, a request whose Host is not an IP literal, `localhost`, the `APP_PUBLIC_URL` host or a listed name gets `421` with `network.host_not_allowed` (`src/api/middleware/host-allow-list.middleware.ts`).
- **Present:** session cookies are host-only by default. A `Domain` attribute is appended to auth `Set-Cookie` headers only when `APP_COOKIE_DOMAIN` is set or the admin setting `network.shareCookiesAcrossSubdomains` is on (default `false`), and then only for a trusted origin — never for an untrusted one. Sharing across subdomains lets any sibling subdomain plant a cookie for the parent domain, so it is an explicit opt-in (`src/utils/cookie-domain.utils.ts`).
- **Present:** `Secure` follows `APP_SECURE`, else the request scheme, else `X-Forwarded-Proto` behind a trusted proxy. At startup the server warns (and continues) when `APP_PUBLIC_URL` is `https` but session cookies would be issued without `Secure` — `APP_SECURE` not `true` and no trusted proxy, or `APP_SECURE=false`. Set `APP_SECURE=true` or an accurate `APP_TRUSTED_PROXY_COUNT` for an HTTPS deployment (`src/utils/cookie-scheme.utils.ts`, `src/index.ts`).
- **Gap:** a general CSRF token for every cookie-authenticated mutation is not present; the defence is the origin guard plus cookie attributes. State-changing GETs are not a CSRF-safe pattern and must not be introduced.

## API keys and secrets

- **Present:** keys are `rv_` + 24 random bytes; only a SHA-256 hash and a 12-character prefix are stored. The raw key is returned exactly once on create/rotate. Expiry is limited to 1–3650 days, rotation swaps the hash in one statement, CRUD clears the 5 s authenticate cache, and changes are audited (`src/services/admin/api-keys.service.ts`).
- **Partial:** scope is `full` or `read_only`; read-only is enforced in the session resolver for non-GET methods. There is no resource- or action-level scope, and the enforcement is method-based — a state-changing GET would not be caught. Unknown scope values degrade to `read_only`.
- **Present:** catalog provider tokens are encrypted at rest with AES via `deriveSecretKey`/`encryptSecret`/`decryptSecret` keyed by `BETTER_AUTH_SECRET` (`src/utils/secret-crypto.utils.ts`, `src/plugins/catalog/plugin-catalog.service.ts`). Plugin `config.json` is owner-only (`0o600`) and writes are serialized (`src/plugins/lifecycle/plugin.config.ts`).
- **Present:** pino log values are sanitized (`src/utils/logging/sanitize.utils.ts`), and diagnostics bundles redact secret-like keys, JWTs, Bearer tokens and home paths (`src/services/admin/admin-diagnostics/redaction.utils.ts`). API keys are never logged in raw form by the CRUD path.
- **Gap:** plugin config secrets are plaintext JSON with restrictive file mode, not a vault; diagnostics redaction is pattern-based and cannot promise protection for arbitrary free-form plugin text. Do not describe either as a secret manager.

## SSRF and outbound network

- **Present:** `guardedFetch` accepts only allowed schemes, requires every DNS-resolved address to be globally routable, pins the connection to the vetted address (closing the DNS-rebinding window), handles redirects manually hop by hop, and drops credentials on cross-origin hops (`src/utils/url-guard.utils.ts`).
- **Present:** `guardedPluginFetch` layers an optional `plugins.http.allowedDomains` allowlist, local-host and IP-literal rejection, a bounded DNS cache and a 30 s timeout on top of the shared guard (`src/plugins/capabilities/plugin.http.ts`). Provider and plugin HTTP should use this client.
- **Gap:** plugins are in-process code, so a bare global `fetch` bypasses the guard; the capability gate covers `host.*` only. Outbound webhook signing (HMAC + timestamp + nonce) and replay protection were not found in the server tree. Both are 1.4.0 targets, not present controls.

## Paths, files and archive extraction

- **Present:** library/user paths are never stat'ed or checked unbounded: `getFileStats`, `statWithTimeout`, `fileExists` and `isRegularFile` are the required helpers (`src/utils/file.utils.ts`). A hung mount must not hang a request.
- **Present:** `resolveWithin` confines lexical paths; `resolveConfinedRealPath` resolves symlinks first and reports `confined` / `escaped` / `missing`, so a link planted inside an allowed root cannot name a file outside it (`src/utils/path.utils.ts`). Archive extraction and plugin path resolution use confinement guards (`src/plugins/catalog/`, `src/services/admin/admin-files.utils.ts`).
- **Present:** the admin orphan-sidecar move resolves its target with `resolveConfinedRealPath` against the active library roots and uses the resolved real path for the stat and rename; a symlink that escapes the library is refused with `sidecar.target_invalid` (`src/services/admin/orphan-sidecars/orphan-sidecars.service.ts`). A lexical path check alone is not enough for this operation.
- **Gap:** confinement is call-site dependent. A new file path handler must opt into these helpers; do not assume the platform confines it automatically. Content-type sniffing and bounded stat are enforced per call site, not by a single route middleware.

## Plugins and capability consent

- **Present:** every `host.*` method goes through `withCapability` / `registerCapability` in `src/plugins/lifecycle/host/plugin-host.factory.ts`. `PluginScope.useCapability` fails fast at registration when a capability is missing from `plugin.json` (`plugin.capability_undeclared`).
- **Present:** providers, analyzers, subtitle providers, jobs, routes, storage and events are registered through the scope, with per-plugin job ids and unsubscribers so teardown cannot remove another plugin's registrations. Plugin writes go through services, not repositories, so they pass the same checks and events as core writes.
- **Present:** manifest v2 validates `apiVersion`, `minServerVersion`, declared permissions with reasons, outbound hosts, quotas, checksum and signature fields; the loader rechecks `minServerVersion` on every boot load. `playbackAuthorize` is an optional host capability that can deny a session or terminate one.
- **Gap:** plugins are trusted in-process Bun ESM: global `fetch`, filesystem, `process` and environment remain reachable, and the access bus is global (one plugin policy can affect others). Signature verification, consent diffs, enforced quotas and a process/WASM sandbox are ADR-0009 hardening targets. Treat every installed plugin as admin-equivalent code until those land.

## Rate limits and availability

- **Present:** a global per-IP limiter plus a route macro with per-user, per-profile and per-parameter buckets; `X-RateLimit-Limit` / `Remaining` / `Reset` headers and `rate_limit.exceeded` (`src/api/middleware/rate-limit.middleware.ts`, `src/config/rate-limit-overrides.utils.ts`). Anonymous callers get one bucket per IP, never a shared "anonymous" bucket. Health, image assets, plugin UI and playback segments are intentionally exempt from the global limit. The expensive catalog reads `/v1/catalog/filter-options` and `/v1/metadata/facets` each have a 30-per-minute route budget and answer `429 rate_limit.exceeded` with a `retry-after` header when it is spent (`catalog.routes.ts`, `metadata.routes.ts`).
- **Present:** an `onRequest` body-size gate reads only `Content-Length` and refuses an oversized declared body with `413 validation.payload_too_large` before JSON parsing, authentication or rate limiting. Ordinary API routes allow 2 MiB; the upload routes carry their own caps (database backups and plugin archives 50 MiB, metadata and library images 50 MiB, subtitles 1 MiB, profile avatars 2 MiB). A request without `Content-Length` (chunked transfer) is left to Bun's 50 MiB `maxRequestBodySize` backstop (`src/api/middleware/request-body-limit.middleware.ts`).
- **Gap:** the limiter is in-process (`InMemoryRateLimiter`); counters are not shared across replicas. Do not claim a cluster-wide quota. Bulk, search, login and plugin-job limits need per-route budgets in their own route files.
- **Present:** health endpoints are `/v1/health/live`, `/v1/health/ready` (public, 503 when the database fails) and `/v1/health/` (`?fresh=true` is admin-only) (`src/api/routes/v1/health.routes.ts`). `GET /metrics` exposes Prometheus series for processes, streams, queues, catalog size and backup health; it accepts an admin session, an admin API key, or a constant-time `METRICS_TOKEN` bearer value when that env var is configured (`src/api/routes/metrics.routes.ts`).

## Audit

- **Present:** `recordAuditSafe` stores actor user id, request id, IP, user agent and before/after values; the service flattens caller context before the repository sees it, so no HTTP concept reaches the data layer (`src/services/admin/admin-audit.service.ts`, `src/services/admin/audit-context.types.ts`). Exports are capped at 10 000 entries so an export never silently drops rows.
- **Gap:** audit writes are detached best-effort side effects (`detachCatching`). They do not fail the request on write failure. Do not present the audit log as an immutable or synchronous security boundary.

## Backup and restore safety

- **Present:** `bun run db:backup` checks integrity and writes an atomic manifest (`formatVersion: 1`) with `sha256`, `sizeBytes`, `createdAt`, `serverVersion`, `migrationTags` and `schemaVersion` (`src/services/admin/database-backup.service.ts`, `src/services/admin/backup-manifest.utils.ts`). `bun run db:check` runs `PRAGMA quick_check`, checks denormalization drift and verifies manifests.
- **Present:** restore verifies the manifest **before** staging, refuses a newer-schema backup instead of downgrading, refuses while streams are active unless forced, copies the backup out of rotation, makes a pre-restore backup of the live database, removes WAL/SHM sidecars and restarts through the platform restart path (`src/services/admin/database-restore.service.ts`). See `release-1.4.0.md` for the checklist.
- **Gap:** offsite copies, signed artifacts and automatic rollback beyond the current path are release targets, not verified controls.

## 1.6.0 changes

Each item names its default and the code that enforces it.

- **Host allow-list (`network.allowedHosts`).** Empty by default, so the check is off. Once it has entries, a request under any other host name is refused with `421` and `network.host_not_allowed`. IP literals, `localhost` and the `APP_PUBLIC_URL` host always pass (`src/api/middleware/host-allow-list.middleware.ts`).
- **Local-network origins (`network.trustLocalNetworks`).** Default `false`. Browsers on private addresses and on `.lan` or `.local` names get no credentialed cross-origin access unless the setting is on. The server's own origin on a loopback, local-network or configured host is accepted (`src/utils/origin-trust.utils.ts`).
- **First-run setup.** With `SETUP_TOKEN_ENABLED` at its default `false`, only loopback clients can create the first administrator; other clients, including private-network (LAN) peers, get `setup.remote_not_allowed`.
- **Login lockout.** Sign-in attempts are counted per account and client address. The per-address limit is `auth.rateLimit.loginAccountMaxAttempts` (default `10`, allowed 3 to 100; the `REELVAULT_LOGIN_ACCOUNT_MAX_ATTEMPTS` environment variable overrides it). Every address together is capped at 50 attempts per account. Both windows are 5 minutes, and a refused attempt returns `rate_limit.exceeded` with `retryAfterSeconds`. The counters live in process memory (`src/services/auth/auth.service.ts`).
- **Quick connect network rule.** `POST /v1/auth/quick-connect/initiate` records the starting device's user agent, address and time. A poll on `POST /v1/auth/quick-connect/check` from another network is refused with `quick_connect.network_mismatch`, and the device's own poll still works. Two addresses are on one network when they share an IPv4 /24 or an IPv6 /64, or when both are loopback (`src/services/auth/quick-connect.service.ts`, `src/utils/client-ip.utils.ts`). A signed-in user reads the recorded details through `POST /v1/auth/quick-connect/request` before approving.
- **Plugin role claims (`auth.pluginRoleClaims`).** Default `false`. With it off, a plugin identity provider's role claim never changes an account's role. With it on, the claim can promote an existing account to administrator (`src/services/auth/plugin-auth.service.ts`).
- **Plugin identity linking.** A provider identity links to the local account with the same e-mail only when the provider reports `emailVerified: true`. An unverified address never signs in to that account, and identities already linked keep their stored mapping. The sign-in routes are `POST /v1/auth/plugin/:providerId/login`, `.../begin` and `.../complete`.
- **Host-only session cookies (`network.shareCookiesAcrossSubdomains`).** Default `false`. Auth cookies no longer get a parent-domain `Domain` automatically; turn the setting on (or set `APP_COOKIE_DOMAIN`) only when a separately hosted UI on another subdomain must share the sign-in. An HTTPS public URL with no `Secure` cookie configuration also logs a startup warning naming `APP_SECURE=true` or `APP_TRUSTED_PROXY_COUNT`.

## Where to add a negative test

`tests/security/` contains the suites for API-key lifecycle, route authorization, data isolation, websocket origin/protocol, plugin archive hostility, plugin storage isolation, stream session guards, backup file paths and documented limits. A change to any control above must add a case that fails when the control is removed, asserting the stable `code`, never message text. See `../AGENTS.md` (Tests) for the six test gates.

## Related documents

- `query-contract.md` — error codes and request validation.
- `plugin-platform.md`, `adr/0009-plugin-runtime.md` — trust tiers and planned hardening.
- `release-1.4.0.md` — backup/restore and artifact verification.
- `agent-workflow.md` — merge gates and verifier review.
- `lan-access.md` — running on a PC, LAN discovery, ports and Docker.
- `push-notifications.md` — what push sends to Expo and how to turn it off.
