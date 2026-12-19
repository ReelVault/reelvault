# Plugin platform (1.7)

The SDK owns the plugin contract (`sdk/plugin/`), the server owns the runtime
(`src/plugins/` and `src/system/extensions/`). This guide records the manifest v2 fields, the
capability gate, consent, the boot floor, the ADR-0009 trust decision and the procedure for adding
a hook or event. For the general layered model see `architecture.md`; for cross-repo contract
changes see `../../AGENTS.md` (`rv-contract-sync`).

## Manifest v2

A plugin's `plugin.json` is read and validated by `src/plugins/lifecycle/plugin.manifest.ts` before
its entry module is imported. The TypeScript source is `PluginManifest` in `sdk/plugin/manifest.ts`.
Omitted optional fields keep their v1 meaning unless a row below says otherwise (for example a
v2 manifest that omits `hosts` gets an empty host grant); `apiVersion` and `isolation` are validated by
`src/plugins/lifecycle/manifest/manifest-v2.validator.ts`.

| Field                                | Status              | Rule                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------ | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`, `name`, `version`, `entry`     | required            | Identifier pattern, non-empty strings, relative entry path.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `capabilities`                       | required, non-empty | Unique names from the SDK vocabulary; unknown names are refused.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `description`, `homepage`, `license` | optional            | Non-empty strings; homepage must be a safe href.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `minServerVersion`                   | optional            | Semver floor, checked on catalog validation **and on every boot load**.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `csp`                                | optional            | Content directives only (`img-src`, `media-src`, `connect-src`, `font-src`, `frame-src`); scripts/styles cannot be widened.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `apiVersion`                         | v2                  | `1` or `2`; omitted means v1. Unsupported values return `plugin.api_version_unsupported`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `isolation`                          | v2                  | Omitted or `"in-process"` in 1.4.0; `"process"`/`"wasm"` are reserved and refused (`plugin.isolation_unsupported`).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `permissions`                        | v2                  | Required for `apiVersion: 2`; declaring it without `apiVersion: 2` is refused (`plugin.api_version_unsupported`). Array of `{ name, reason }`; at most 32, names must be known capabilities, no duplicates, non-empty reason.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `hosts`                              | declared            | At most 50 plain http(s) hosts (optional scheme and/or port, no path, no wildcard, no credentials). Enforced on every `host.http.fetch` and provider HTTP call whenever declared — including v1 manifests that list hosts: an entry covers its own hostname and its subdomains; a written scheme must equal the request scheme and a written port the request port, while an omitted scheme or port allows any http(s) scheme or port. An undeclared host fails with `plugin.http.host_not_declared`. An explicit empty list grants nothing (and a v2 manifest with an omitted `hosts` field gets an empty grant); only a legacy v1 manifest that omits `hosts` stays unrestricted by the manifest.                                                               |
| `quotas`                             | declared            | Ceilings: `storageBytes` ≤ 1 GiB, `httpRequestsPerMinute` ≤ 10000, `cpuMsPerCall` ≤ 300000, `memoryBytes` ≤ 512 MiB. Enforced whenever the field is declared (including v1 manifests that declare it). `storageBytes` is enforced across key-value storage and blobs per plugin (`plugin.storage_quota_exceeded`); `httpRequestsPerMinute` limits plugin HTTP traffic — every `host.http.fetch`/provider call and each followed redirect — in a fixed one-minute window (`plugin.http.rate_limited`). Omitted limits have no server default: `httpRequestsPerMinute` omitted means no request cap, and `storageBytes` omitted has no total key-value cap. `cpuMsPerCall`/`memoryBytes` are validated but not enforceable in-process without isolation (ADR-0009). |
| `checksum`                           | v2                  | `sha256-<64 hex>` catalog digest of the package.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `signature`                          | v2                  | Base64url signature (32–512 chars) over the checksum, when the catalog signs releases.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |

Validation failures are `DomainError("validation", …, { code, params })` with stable codes
(`plugin.permission_duplicate`, `plugin.host_wildcard_unsupported`, `plugin.quota_invalid`, …).
The manifest is cached by `(size, mtimeMs)`, so an upgrade that rewrites it in the same
millisecond still reads fresh. `hosts` and `quotas` restrictions apply whenever the fields are
declared, including on v1 manifests; a v1 manifest that declares `permissions` is rejected rather
than silently auto-granted.

`contributes` is optional. When a key is present, the loader compares it with what the plugin
registered during `setup()`: routes, events, jobs, operations, services, and the provider kinds
the host can observe (metadata, subtitle, analyzer and auth). `contributes.ui` is the UI manifest
path the loader reads (default `./ui.json`); a path outside the package is skipped. A missing or undeclared entry fails the load
with `plugin.contributions_mismatch`. Search, discovery and notification provider entries stay
consent metadata until the host has a registration path for them.

`quotas.storageBytes` and `quotas.httpRequestsPerMinute` are enforced by the capability host for every plugin HTTP call, including provider initialization.
The storage allowance is shared by key-value entries and blobs, and quota-checked writes are
serialized per plugin so the two stores cannot race past it. Redirect hops are charged against
`httpRequestsPerMinute` like the initial request. CPU and memory ceilings remain manifest metadata
until plugins run behind a process boundary.

### Capabilities

`PLUGIN_CAPABILITIES` in the SDK's `plugin/vocabulary.ts` is the single source of truth;
`PLUGIN_CAPABILITY_SET` is the membership check. The 1.4.0 vocabulary holds 29 names:

- reads and writes: `mediaRead`, `mediaWrite`, `metadataRead`, `metadataWrite`, `historyRead`,
  `artifactsRead`, `artifactsWrite`, `markers`;
- providers and analyzers: `metadataProvider`, `providerAccess`, `subtitleProvider`,
  `mediaAnalyzer`;
- execution and transport: `ffmpegRun`, `jobs`, `storage`, `httpFetch`, `httpRoute`,
  `httpPublicRoute`;
- extension points: `eventHandler`, `accessPolicy`, `playbackAuthorize`, `profilePolicy`,
  `pluginService`, `searchHooks`, `discoveryHooks`;
- delivery: `notification`, `notificationChannel`, `realtimeRooms`;
- identity: `authProvider`.

Every host method passes through `withCapability()` → `scope.useCapability()`; a missing declaration
throws `plugin.capability_undeclared` and a declaration the administrator did not grant throws
`plugin.capability_not_granted`. Plugins reach data through **services, never repositories**,
so plugin writes pass the same checks, hooks and events as core writes. `hooks.*` and `events.on`
are gated by `eventHandler`.

This gate is a self-declaration check, not an OS boundary. The 1.4.0 runtime model is hardened
in-process: installed plugins are trusted code with admin-equivalent capability. Do not describe
the capability list as containment.

### Playback authorization

`host.playback` exists only for a plugin that declares `playbackAuthorize` and, for a v2 manifest,
holds an approved grant for it. The plugin replaces the `authorize` method on the returned slot
during setup, and that function decides every later session — the default allows.

The bus holds a **stable delegate**, not the slot: the delegate reads the method the plugin
installed at call time and runs it through the capability gate, so a replacement applies to the
next session and can never bypass the declaration or grant the slot was created from. Replace the
method (`host.playback.authorize = fn`); assigning a new object to `host.playback` is outside the
contract and is ignored by the bus.

`{ allowed: false, code }` stops session creation as `stream.plugin_denied` with
`params: { pluginId, reason: code }`. A throw, rejection or timeout is also a denial
(`reason: "PLUGIN_AUTHORIZE_UNAVAILABLE"`), so a broken authorizer never opens playback.
`host.playback.terminate(sessionId, reason)` stays host-owned: it releases a running session
through the streaming manager and reports whether the session was known.

### Request-scoped reads

A plugin route runs inside a request context that binds the plugin, the caller and the active
profile (`plugins/lifecycle/host/plugin-request-context.store.ts`). Reads of a person's data follow that
binding:

- `host.history.read`/`stats` require a profile-bound request: no context, a public route or a
  missing profile fails with `plugin.history_context_required`; a profile id that differs from the
  request profile fails with `plugin.history_profile_forbidden`.
- `host.profilePolicies.getForProfile(profileId)` reads only the request profile; another profile
  fails with `plugin.profile_policy_profile_forbidden`, and a public route fails with
  `plugin.profile_policy_context_required`.
- `host.metadataWrite.setUserRating`/`setWatched` follow the same binding: a request may only write
  its own profile and another profile fails with `profile.not_owned`; a public, unprofiled or
  foreign-plugin context is refused with `forbidden`.

A job or scheduled task has no request context. `profilePolicies.getForProfile` then reads the
profile the job names, which is how an enforcer reaches the profile it acts for, and
`metadataWrite` writes the profile it names; `history` stays unavailable there, and background
work accumulates events into plugin storage instead.

### Consent and the boot floor

- **Boot floor:** `PluginLoader.load()` rechecks `minServerVersion` with `minServerVersionError`
  (`plugin.server_too_old`) after reading the manifest, even if package validation already passed.
  A plugin installed by an older server or dropped in by hand must not boot on a server below its
  floor. The installer's `checks.guard.ts` applies the same floor to installs/upgrades.
- **Consent:** manifest v2 permissions with reasons stay inactive until an administrator approves
  them. The loader compares the grant's permission hash with the manifest's capabilities, reasons,
  outbound hosts, quotas, route access, providers, operations, CSP sources, dependencies,
  `conflictsWith`, `provides`/`requires`, the UI manifest path and the SHA-256 of `ui.json` content
  (`schemaRef` files inlined into the UI manifest are not separately hashed); a change revokes the
  approval until it is renewed (`plugin.consent_required`). An existing v2
  grant created before this hash extension is reported `outdated` and needs re-approval once
  (fail closed). Legacy v1 manifests keep loading without a consent step and receive an automatic
  `legacy` grant on every boot; approving or revoking their grant is refused with
  `plugin.api_version_unsupported` because the next load would auto-grant them again. This is the
  accepted 1.7 trust model: v1 plugins are trusted in-process with admin-equivalent access, and the
  full process/WASM sandbox is a 1.8 target.
- **Install verification:** a catalog install verifies the downloaded archive checksum, then reads
  the extracted package manifest before installing and refuses a package whose `id`/`version` does
  not match the selected catalog entry (`plugin.manifest_changed`) or whose declared `checksum`
  differs from the catalog checksum (`plugin.checksum_mismatch`).

### Admin contribution view

`GET /admin/plugins/:pluginId/contributions` (SDK `admin.getPluginContributions`) shows what a
plugin declared and what it actually registered, without reading server internals. The response has
two summaries with the same shape — `declared` from the manifest and `runtime` from the live scope
and buses — covering routes, events, jobs, operations, providers, services, hooks and access
policies. `quotas.declared` repeats the manifest ceilings and `quotas.usage` reports storage bytes
(key-value plus blobs, one shared allowance) and HTTP requests spent in the current one-minute
window with the seconds until it resets.

Hooks and access policies are runtime-only kinds the manifest cannot declare, so their `declared`
arrays are always empty. The view lists hook points, event names and policy ids, never a handler
function, a candidate, a configuration value or a secret. The HTTP read peeks at the same limiter key as
enforcement, so opening the admin page never consumes a plugin's request budget. A disabled or
unloaded plugin still answers from the manifest on disk with an empty runtime summary; an id that
is neither loaded nor installed is a not-found.

## Plugin UI assets under `/v1/plugins/ui/:pluginId/*`

The static bundle is public and CORS-open because a separately hosted web UI imports it as ESM;
it is secret-free. An administrator hiding the whole plugin interface switches off serving those
assets (`plugin.not_found`). The server refuses HTML files and extension-less SPA fallbacks
(plugin UI is ESM modules, images and host-rendered schemas, not documents executed on the app
origin), keeps `.svg` as an image but returns `X-Frame-Options: DENY` with a sandboxed,
script-free CSP (`script-src 'none'`, `frame-ancestors 'none'`) on the asset response, and never
serves `config.json`, the server entry, `node_modules` or hidden segments. Admin-only surfaces
stay filtered from the UI manifest; the custom-element bundle is one file per plugin and remains
public, so admin-only actions rely on their server routes' authorization rather than hiding code.

## Plugin routes under `/ext/:pluginId/*`

A plugin never owns a top-level URL. Every route it declares with `route({ method, path, ... })`
from `@reelvault/sdk/plugin` is served at `/v1/ext/<pluginId><path>` through the core
authorization and lifecycle boundary; the pre-1.7 `/v1/plugins/<id>/…` form no longer exists.

- **Methods:** `GET`, `POST`, `PUT`, `PATCH` and `DELETE`. Declare the route in `setup()`, and
  grant the `httpRoute` capability (`httpPublicRoute` for `access: "public"`).
- **Access:** the default is an authenticated user or admin. A public route answers anonymous
  callers and always sees `{ id: "", role: "public" }`.
- **Contract:** give the route `body`, `query`, `params` and `response` TypeBox schemas. The core
  validates the request against them, and the response schema is what the OpenAPI document and
  generated clients rely on. Name the schemas (`$id`) and describe each field.
- **Query:** the handler receives the query as a flat object of strings. A repeated key
  (`?id=a&id=b`) keeps only the last value, so declare an array in the route schema when a
  caller may send one more than once.
- **Replies:** use `ok()`, `created()`, `fail(status, code, params?)` and `sse()`. Errors carry a
  stable `code`, never display text. A missing resource is a `404`, a delete is a `204`, and a
  mutation returns the changed resource.
- **Limits:** each plugin is limited to 300 requests per minute per profile, and request bodies
  are capped by the runtime's `maxRouteBodyBytes`.
- **Placement:** use `/ext` only for the plugin's own resources. Reading or changing core
  resources goes through the plugin host services, so core checks, events and hooks still run.

## ADR-0009 — plugin runtime isolation

`docs/adr/0009-plugin-runtime.md` records the accepted 1.4.0 decision:

- 1.4.0 ships **hardened in-process plugins**: one capability host, the manifest v2 format checks
  above, administrator-approved consent enforced by the loader (a changed declaration revokes it)
  and storage/HTTP quota enforcement. The ADR's full fallback also calls for no global
  `fetch`/fs/proc in the plugin realm (risk reduction, not a proof), enforceable CPU and memory
  ceilings and a sandboxed runtime; those are targets, not delivered facts.
- A time-boxed Bun child-process + JSON-RPC spike (`scripts/spikes/plugin-isolation/`) proved the
  plumbing but showed it is a **fault boundary, not a security boundary**: `fetch`, `process.env`
  and `Bun.spawn` stay reachable, and roughly half the capability surface is register-style
  (callbacks/classes) that cannot cross JSON-RPC. Spike timings are not release benchmark results.
- Process isolation is deferred to 1.4.x. Its gate is making capability registration
  serialisable (descriptors + host proxy) in the SDK, adding a `sandboxed` trust tier and an OS
  sandbox, then re-running the platform matrix.
- The residual risk is high by design: a successful in-process escape is admin-equivalent.
  Mitigations are least privilege, consent, detection and audit — not containment.

## Adding a hook or event

Hooks are **before** core acts; events are **after** something happened. Both buses live in
`src/system/extensions/` and are reached through the host object built by
`src/plugins/lifecycle/host/plugin-host.factory.ts`. Never call a plugin directly from a route or
repository.

### New hook

1. Define the candidate type and handler in `sdk/plugin/hooks.ts` (or an existing candidate module)
   and add the registration method to `PluginHost["hooks"]`. Add SDK tests with literal shapes.
2. Add the candidate to `PluginHookCandidates` and a handler table entry to `PluginHookBus` in
   `src/system/extensions/plugin.hooks.ts`; export the name through `PLUGIN_HOOK_NAMES`.
3. Expose it in `buildHooksCapability()` with `withCapability(scope, "eventHandler", …)`.
4. Call `pluginHookBus.run(name, originalCandidate)` immediately before the core action. The call
   site **validates the returned candidate** — only it knows which fields a plugin may change.
   `rejectPluginHook()` aborts the action as `plugin.hook_rejected`; other failures are logged and
   skipped. Candidates are cloned and frozen between handlers; every handler is time-boxed.
5. Test with a real hook registered on `pluginHookBus` and unsubscribed in `afterEach` (see
   `AGENTS.md`, "Plugin hooks"). Assert the resulting core behavior and the refusal, not the call.

Current hook points: `beforeArtifactCreate`, `beforeMediaRecognition`, `beforeMetadataSave`.

### New event

1. Add the event name and payload to `PluginEventDataMap` in `sdk/plugin/events.ts` with a test for
   the envelope (`eventId`, `payloadVersion: 1`, `occurredAt`, `correlationId`).
2. Publish from the service/module that owns the fact using
   `pluginEventBus.publish(name, payload)` (fire-and-forget) or `emit` when the caller must await.
   Handlers are time-boxed; failures are logged, never surfaced to the request.
3. No bus registry change is needed: `PluginEventBus` keys handlers by `PluginEventName`. Plugins
   subscribe through `host.events.on()` gated by `eventHandler`.
4. Test the payload at the publishing site and confirm core behavior is unaffected by a failing
   or slow handler. Unsubscribe real handlers in `afterEach`.

## Related documents

- [`adr/0009-plugin-runtime.md`](adr/0009-plugin-runtime.md) — full decision, options, evidence and verification.
- `server-capabilities.md` — viewer, permissions and actions (client-facing decisions).
- `architecture.md` — extension buses, lifecycle and "where to add a change".
- `../../reelvault/TODO.md` — planned hook call sites; `../../AGENTS.md` — merge order.
