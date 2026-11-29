# Plugin platform (1.4.0)

The SDK owns the plugin contract (`sdk/plugin/`), the server owns the runtime
(`src/plugins/` and `src/system/extensions/`). This guide records the manifest v2 fields, the
capability gate, consent, the boot floor, the ADR-0009 trust decision and the procedure for adding
a hook or event. For the general layered model see `architecture.md`; for cross-repo contract
changes see `../../START-HERE.md` (`rv-contract-sync`).

## Manifest v2

A plugin's `plugin.json` is read and validated by `src/plugins/lifecycle/plugin.manifest.ts` before
its entry module is imported. The TypeScript source is `PluginManifest` in `sdk/plugin/manifest.ts`.
Omitted v2 fields keep their v1 meaning; `apiVersion` and `isolation` are validated by
`src/plugins/lifecycle/manifest/manifest-v2.validator.ts`.

| Field                                | Status              | Rule                                                                                                                                                                                                                                                        |
| ------------------------------------ | ------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `id`, `name`, `version`, `entry`     | required            | Identifier pattern, non-empty strings, relative entry path.                                                                                                                                                                                                 |
| `capabilities`                       | required, non-empty | Unique names from the SDK vocabulary; unknown names are refused.                                                                                                                                                                                            |
| `description`, `homepage`, `license` | optional            | Non-empty strings; homepage must be a safe href.                                                                                                                                                                                                            |
| `minServerVersion`                   | optional            | Semver floor, checked on catalog validation **and on every boot load**.                                                                                                                                                                                     |
| `csp`                                | optional            | Content directives only (`img-src`, `media-src`, `connect-src`, `font-src`, `frame-src`); scripts/styles cannot be widened.                                                                                                                                 |
| `apiVersion`                         | v2                  | `1` or `2`; omitted means v1. Unsupported values return `plugin.api_version_unsupported`.                                                                                                                                                                   |
| `isolation`                          | v2                  | Omitted or `"in-process"` in 1.4.0; `"process"`/`"wasm"` are reserved and refused (`plugin.isolation_unsupported`).                                                                                                                                         |
| `permissions`                        | v2                  | Array of `{ name, reason }`; at most 32, names must be known capabilities, no duplicates, non-empty reason.                                                                                                                                                 |
| `hosts`                              | v2                  | At most 50 plain http(s) hosts (optional scheme/port, no path, no wildcard, no credentials).                                                                                                                                                                |
| `quotas`                             | v2                  | Format-checked ceilings: `storageBytes` ≤ 1 GiB, `httpRequestsPerMinute` ≤ 10000, `cpuMsPerCall` ≤ 300000, `memoryBytes` ≤ 512 MiB; omitted limits use server defaults. Host-side enforcement of these limits is an ADR-0009 target, not yet in the loader. |
| `checksum`                           | v2                  | `sha256-<64 hex>` catalog digest of the package.                                                                                                                                                                                                            |
| `signature`                          | v2                  | Base64url signature (32–512 chars) over the checksum, when the catalog signs releases.                                                                                                                                                                      |

Validation failures are `DomainError("validation", …, { code, params })` with stable codes
(`plugin.permission_duplicate`, `plugin.host_wildcard_unsupported`, `plugin.quota_invalid`, …).
The manifest is cached by `(size, mtimeMs)`, so an upgrade that rewrites it in the same
millisecond still reads fresh.

### Capabilities

`PLUGIN_CAPABILITIES` in `sdk/plugin/vocabulary.ts` is the single source of truth for the 19 names:
`metadataProvider`, `providerAccess`, `subtitleProvider`, `mediaAnalyzer`, `mediaRead`,
`metadataRead`, `artifactsRead`, `artifactsWrite`, `ffmpegRun`, `markers`, `jobs`, `eventHandler`,
`storage`, `httpRoute`, `accessPolicy`, `notification`, `notificationChannel`, `httpFetch`,
`playbackAuthorize`.
Every host method passes through `withCapability()` → `scope.useCapability()`; a missing declaration
throws `plugin.capability_undeclared`. Plugins reach data through **services, never repositories**,
so plugin writes pass the same checks, hooks and events as core writes. `hooks.*` and `events.on`
are gated by `eventHandler`.

This gate is a self-declaration check, not an OS boundary. The 1.4.0 runtime model is hardened
in-process: installed plugins are trusted code with admin-equivalent capability. Do not describe
the capability list as containment.

### Consent and the boot floor

- **Boot floor:** `PluginLoader.load()` rechecks `minServerVersion` with `minServerVersionError`
  (`plugin.server_too_old`) after reading the manifest, even if package validation already passed.
  A plugin installed by an older server or dropped in by hand must not boot on a server below its
  floor. The installer's `checks.guard.ts` applies the same floor to installs/upgrades.
- **Consent:** ADR-0009 defines the target: manifest v2 permissions with reasons, an admin-visible
  permission diff, no enable until an admin approves, and consent revoked on any diff at upgrade.
  The v2 fields are validated today; the approval/grant diff in the loader is **not** part of the
  merged runtime yet. Until it lands, treat `permissions[]` as disclosure, not as an enforced
  grant. Do not claim in docs or UI that an unapproved capability is blocked.

## ADR-0009 — plugin runtime isolation

`docs/adr/0009-plugin-runtime.md` records the accepted 1.4.0 decision:

- 1.4.0 ships **hardened in-process plugins**: one capability host, and the manifest v2 format
  checks above. The ADR's full fallback also calls for admin-approved permissions, no global
  `fetch`/fs/proc in the plugin realm (risk reduction, not a proof), enforced quotas and a negative
  security suite; the loader-side parts beyond validation and the boot floor are targets, not
  delivered facts.
- A time-boxed Bun child-process + JSON-RPC spike (`scripts/spikes/plugin-isolation/`) proved the
  plumbing but showed it is a **fault boundary, not a security boundary**: `fetch`, `process.env`
  and `Bun.spawn` stay reachable, and roughly half the capability surface is register-style
  (callbacks/classes) that cannot cross JSON-RPC. Spike timings are not release benchmark results.
- Process isolation is deferred to 1.4.x. Its gate is making capability registration
  serialisable (descriptors + host proxy) in the SDK, adding a `sandboxed` trust tier and an OS
  sandbox, then re-running the platform matrix.
- The residual risk is high by design: a successful in-process escape is admin-equivalent.
  Mitigations are least privilege, consent (when enforced), detection and audit — not containment.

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
- `../../reelvault/TODO.md` — planned hook call sites; `../../START-HERE.md` — merge order.
