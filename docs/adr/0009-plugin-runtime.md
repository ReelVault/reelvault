# ADR 0009 — Plugin runtime isolation for 1.4.0

- **Status:** Accepted for 1.4.0. Process isolation is deferred to 1.4.x as optional hardening. TODO 4.6 is closed against this decision; the worker/process boundary and its infinite-loop acceptance belong to that follow-up.
- **Date:** 2026-11-28
- **Owner:** Plugin architect (WP C1)
- **Sources:** master plan §C.2, D-009, §15; `plugin.loader.ts`; `plugin-host.factory.ts`; `sdk/plugin/**`; `sdk/testing/**`; the nine `plugins/plugins/*`; security tests in `tests/security/plugin-*.test.ts`.

## Decision

ReelVault 1.4.0 **does not ship process-isolated third-party plugins**. It ships
the D-009 fallback as the complete 1.4.0 model: **hardened in-process plugins**
with a single capability host, admin-approved manifest permissions, no global
`fetch`/fs/proc in the plugin realm, quotas and a negative security suite. A
time-boxed spike (`scripts/spikes/plugin-isolation/`) shows that a Bun child
process plus JSON-RPC is technically viable and fast in steady state, but it is
a **fault boundary, not a security boundary**, and the current SDK contract
cannot cross it without changes that are out of scope for 1.4.0.

## Context — the current trust model

`PluginLoader.load()` imports each plugin entry with a dynamic
`import(pathToFileURL(entryPath).href)` into the **same Bun process** as the
server (`src/plugins/lifecycle/plugin.loader.ts:190-212, 279-297`).
`setup()` receives the object built by `createPluginHost()`
(`src/plugins/lifecycle/host/plugin-host.factory.ts:228-256`). Every host
method passes through `withCapability()` → `scope.useCapability()`, which throws
`plugin.capability_undeclared` when the capability is missing from the plugin's
own manifest (`src/plugins/lifecycle/host/plugin.scope.ts:86-93`, bound at
`plugin.loader.ts:317`).

That is the **only** gate. It is a self-declaration check, not an OS boundary,
not an admin grant and not a runtime restriction. The 18 capabilities in
`sdk/plugin/vocabulary.ts:9-28` describe what host methods exist; they do not
constrain what plugin code can do. A plugin is admin-equivalent: it shares the
process, its memory, its globals and its filesystem access.

### Concrete bypasses observed in the code and audits

| Bypass                                   | Evidence                                                                                                                                                                | Impact                                                          |
| ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Bare global `fetch` skips the SSRF guard | `plugins/plugins/cinemamode/src/tmdb.client.ts:107` calls `fetch(url, …)` instead of `host.http.fetch`; the guarded client is `src/plugins/capabilities/plugin.http.ts` | Private-network and metadata-service requests, allowlist bypass |
| Full filesystem/env access               | Plugin code runs in-process; no global stripping before `import()`; `process.env`, `Bun.file`, `node:fs` are reachable                                                  | Reads `.env`, plaintext secret JSON (0600), SQLite files        |
| Process and network primitives           | Same privilege as the server: `Bun.spawn`, `Bun.connect`, `process.exit`                                                                                                | Arbitrary commands, raw sockets, server shutdown                |
| Self-declared capabilities               | `setDeclaredCapabilities(manifest.capabilities)` uses the plugin's own `plugin.json`; no admin grant or consent diff in `PluginLoader`                                  | Malicious plugin declares all 18 capabilities                   |
| Process-wide access policy               | `pluginAccessBus.check()` is global; one plugin's policy can deny every stream (plan §C.9)                                                                              | Cross-plugin denial of service                                  |
| Unauthorised realtime targets            | `host.realtime.sendToUser/sendToProfile/sendToSession` accept arbitrary ids (`plugin-host.factory.ts:218-223`, plan §C.11)                                              | Push to users the plugin has no relationship with               |
| Non-host timers survive unload           | `scope.cleanup()` only owns host-registered entries; lifecycle steps are time-boxed with `withTimeout` but the underlying work is not cancelled                         | Work continues after disable/uninstall                          |
| Boot-time version gap                    | `minServerVersion` is checked during package validation (`plugin-package.validator.ts:53-55`) but not rechecked by `PluginLoader.load()`                                | Older servers can load a package validated elsewhere            |
| UI is same-origin                        | UI contributions are rendered in the host app; CSP only extends content directives (`sdk/plugin/manifest.ts:17-22`)                                                     | No UI trust boundary for plugin-provided content                |

The existing security tests are good at what they cover — package traversal and
device entries (`tests/security/plugin-archive-hostile.test.ts`), per-plugin
storage isolation and quotas (`tests/security/plugin-storage-isolation.test.ts`)
— but they test the host services, not the behaviour of hostile _plugin code_.

## Options considered

1. **In-process (current).** Plugin ESM imported into the server; host object passed by reference.
2. **Bun child process + JSON-RPC (spiked).** Plugin in a second Bun process; NDJSON over stdin/stdout; host owns all capabilities and filesystem/network state.
3. **QuickJS / WASM.** Embedded JS engine with explicit host functions; no native Bun APIs inside the guest.
4. **Deno subprocess.** TypeScript-native second runtime with OS-level `--allow-*` permissions.
5. **Extism (WASM).** WASM guest modules calling typed host functions through an Extism runtime.

### Evaluation against the 1.4.0 criteria

| Criterion                       | In-process                                           | Bun child + JSON-RPC                                                                                                                                    | QuickJS / WASM                            | Deno                                           | Extism                                              |
| ------------------------------- | ---------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------- | ---------------------------------------------- | --------------------------------------------------- |
| Linux                           | Current, working                                     | Spiked and working                                                                                                                                      | Library/engine available, not spiked      | Viable, not spiked                             | Viable, not spiked                                  |
| macOS / Windows                 | Current                                              | Unverified; spawn flags, pipes and exit-code semantics need a matrix                                                                                    | Best portability (pure WASM)              | Cross-platform runtime, unverified here        | Cross-platform runtime, unverified here             |
| Docker                          | Current                                              | Same binary in image, but no OS sandbox applied; unverified                                                                                             | Small runtime, unverified                 | Extra runtime in image                         | Extra runtime in image                              |
| Async I/O                       | Native, all Bun APIs                                 | Works for serialisable calls; **register-style capabilities pass functions and cannot cross JSON**                                                      | Needs a bespoke promise/event-loop bridge | Native Web I/O, but host calls still cross IPC | Host functions only; guest is synchronous by design |
| Startup / route latency         | Zero startup cost; direct calls                      | 7.7–9.6 ms typical spawn-to-ready; p50 0.19–0.61 ms per full host call (spike)                                                                          | Low, unmeasured                           | Higher (second runtime boot), unmeasured       | Low guest start, unmeasured                         |
| Provider fan-out                | Direct in-process promises                           | 8 concurrent host calls: 0.26–0.48 ms median; fan-out must be redesigned as serialisable calls                                                          | Host-function fan-out; unmeasured         | IPC fan-out; unmeasured                        | Host-function fan-out; unmeasured                   |
| Packaging                       | No change                                            | Uses the Bun binary already shipped                                                                                                                     | New WASM/engine dependency                | Ships a second runtime (~tens of MB)           | Ships Extism runtime + guest toolchain              |
| Migration of 9 official plugins | 9/9 by definition                                    | Pilots only: `notify-webhook` (notification channel = function registration) and `community-markers` (routes, storage, markers) both register callbacks | Rewrite to engine APIs                    | Rewrite to Deno APIs and npm resolution        | Rewrite to a PDK/toolchain                          |
| Developer experience            | Existing CLI, `PluginTestHost`, in-process debugging | Two-process debugging, serialisation errors, no shared objects                                                                                          | New toolchain, weak TypeScript/Bun parity | Good TS DX, two runtimes to install            | Specialised toolchain, no Bun APIs                  |

The decisive constraint is not latency — the spike shows IPC is cheap — but the
**contract**. Roughly half of the capability surface is register-style:
`providers.register`, `subtitles.register`, `media.registerAnalyzer`,
`jobs.register`, `tasks.register`, `routes.register`, `events.on`, all three
`hooks.*`, `access.register` and `notificationChannels.register` accept
functions or class instances. Those cannot be sent over JSON-RPC without
replacing them with serialisable descriptors and a host-side proxy — a change
to the SDK and runtime C2/C3 contracts, explicitly out of scope for this spike.

`plugin.probeGlobals` in the spike guest reports `fetch`, `process.env` and
`Bun.spawn` as reachable. A plain `Bun.spawn` child therefore does **not** stop
the original bypasses; it only stops a crash or a hung promise from taking down
the host. Real containment would additionally need an OS sandbox (Landlock or
seccomp on Linux, `sandbox-exec` on macOS, AppContainer/job objects on Windows)
and a clean environment — none of which was in the time-box.

## Recommendation

- **1.4.0:** implement the hardened in-process fallback in full. Treat it as
  the delivered security model, not as a temporary gap. Document that an
  installed plugin is trusted code with admin-equivalent capability and that
  genuine sandboxing arrives in 1.4.x.
- **Do not** introduce a second runtime, a WASM engine or a child-process tier
  in 1.4.0. The spike is evidence for a 1.4.x design, not a shippable feature.
- **1.4.x gate for isolation:** first make capability registration serialisable
  (descriptor objects + host proxy) in the SDK, then add a `sandboxed` trust
  tier for data-only plugins (`metadataProvider`, `subtitleProvider`,
  `httpFetch`, `storage`) with an OS sandbox around each child. Re-run the
  platform matrix before promising cross-process isolation.

## Fallback design — hardened in-process (the 1.4.0 model)

1. **Capability host.** One choke point for every privileged operation. No
   plugin-visible method may reach a service, repository, socket or timer
   except through it. Each call re-checks the _approved_ grant set, applies a
   quota (request count, bytes, domains, registrations) and writes an audit
   record with the plugin id.
2. **Manifest permissions + admin consent.** Manifest v2 carries
   `apiVersion`, `permissions[]` with `reason`, `hosts[]`, `quotas`, checksum
   and optional signature. Installation shows a permission diff; a plugin is
   not enabled until an admin approves it, and any diff revokes consent.
   `minServerVersion` and ABI are checked on every boot load, not only at
   catalog validation.
3. **No global `fetch`/fs/proc in the plugin realm.** Freeze or shadow globals
   before importing the entry; make dynamic imports resolve only inside the
   materialised runtime mirror; statically reject `node:fs`, `node:child_process`,
   `node:net`, `bun` and absolute-path imports at `check`/`pack` time; pass
   configuration through `host.config` rather than `process.env`. This is risk
   reduction, not a proof: same-process JS can recover deleted globals, so
   step 1 remains the actual boundary.
4. **Scoped buses and calls.** One access policy per plugin with an explicit
   scope; post-hook validation at every call site; realtime targets authorised
   against the acting user; hooks and event handlers bounded and time-boxed;
   plugin timers and listeners registered only through the host so cleanup can
   revoke them.
5. **Security suite.** Negative tests that fail when a bypass returns:
   bare `fetch` reaching a private address, `node:fs` read of a sentinel,
   `process.env` read, child spawn, `process.exit`, undeclared capability,
   capability outside the approved grant, consent diff on upgrade, unlimited
   registration, cross-plugin storage leak, cross-user realtime push, global
   access-policy denial, boot with too-old server. Extend the existing archive
   and storage tests rather than replacing them.
6. **UX and docs.** Admin UI shows the grant set and the "trusted code" warning;
   the authoring guide states the same-origin UI limitation.

## Consequences and risks

- Residual risk stays high by design: a successful in-process escape is still
  admin-equivalent. Mitigations are detection, least privilege and consent —
  not containment.
- Global freezing can break legitimate libraries that capture `fetch` at import
  time; plugin authors must use `host.http.fetch`. This is an intentional
  breaking change for 1.4.0 migration (WP C5).
- Serialising the register-style capabilities later is a contract change; doing
  it early in 1.4.0 would put the SDK freeze and the nine-plugin migration on
  the critical path.
- The spike numbers are load-sensitive; they must not be quoted as benchmark
  gate results or as evidence for macOS/Windows/Docker behaviour.

## Verification

- Spike: `bun scripts/spikes/plugin-isolation/host.script.ts` — host-enforced
  refusal, per-call timeout, `exit(9)` containment and recovery all pass.
- Static checks on the spike files: Biome, type-aware oxlint and
  `bun run lint types` pass.
- Measurements and their limits: `scripts/spikes/plugin-isolation/MEASUREMENTS.md`.
- Acceptance of the fallback belongs to WP C2/C3/C5/C6, not to this ADR.
