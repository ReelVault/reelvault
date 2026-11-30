# ADR 0010 — Extension kernel on manifest v2

- **Status:** Accepted for 1.4.0. 1.4.0 has not been tagged at the time of writing, so this ADR records the agreed contract and its implementation targets, not a released feature. Process isolation stays deferred per ADR 0009.
- **Date:** 2026-11-30
- **Owner:** Plugin architect (WP C1)
- **Sources:** master plan §C.2 / D-009 / §15 via ADR 0009; `sdk/plugin/{manifest,operations,types,vocabulary}.ts`; `src/system/extensions/plugin.{operations,hooks}.ts`; `src/plugins/lifecycle/manifest/manifest-v2.validator.ts`; `src/plugins/lifecycle/host/plugin-host.factory.ts`; `docs/plugin-platform.md`; `docs/release-1.4.0.md`.

## Context

Manifest v2 was introduced in 1.4.0 on 2026-11-28. It added `apiVersion`, `isolation`,
`permissions`, `hosts`, `quotas`, `checksum`, `signature` and `minServerVersion` to the
plugin contract (`docs/plugin-platform.md:9-34`, `CHANGELOG.md:1026,1053`). 1.4.0 is still
unreleased: the SDK publication gate and version alignment are open
(`docs/release-1.4.0.md:9-53`). There is therefore no installed base of v2 plugins to
migrate away from.

The existing extension surface has three buses: events after something happened, hooks
before core acts, and access checks for allow/deny decisions
(`docs/plugin-platform.md:83-114`, `AGENTS.md`, "Plugin extension points"). Hooks carry one
candidate type and a single phase; a hook returns a replacement candidate or rejects the
action (`src/system/extensions/plugin.hooks.ts:10-37,62-101`). That shape does not cover
seams that must wrap core work or transform its result, and it offers the host no typed
input/output pair for the call site to validate.

Three more facts constrain the design:

- Plugin registrations are currently imperative (calls made from `setup()`). A manifest
  cannot describe them to an installer or to an admin consent screen, and there is no way
  to state that one plugin needs a contract another plugin provides.
- `apiVersion` is used for three different things in the codebase: the plugin manifest
  shape (`sdk/plugin/manifest.ts:78-79`), the host's own compatibility floor (SDK semver
  plus `minServerVersion`, `docs/release-1.4.0.md:30-44`), and the catalog document format
  (`PLUGIN_CATALOG_API_VERSION` is `1` and the catalog rejects `2` in
  `src/plugins/catalog/catalog-manifest.utils.ts:69,184-188`;
  `src/plugins/catalog/catalog-manifest.test.ts:40-41`). Conflating them would force a
  catalog and host break to move together.
- The runtime trust model is unchanged: plugins are trusted in-process code, grants are
  least privilege rather than containment, and process isolation is deferred
  (ADR 0009, `docs/plugin-platform.md:48-50,64-81`).

## Decision

1. **Keep `apiVersion: 2` and extend it additively. Do not introduce v3.** v2 was
   introduced in an unreleased version, so a new top-level version would only split the
   set of plugins that have never shipped. A v1 plugin (omitted `apiVersion`, or `1`)
   keeps legacy behavior: capabilities are disclosed and auto-granted, and no new
   declaration is required. A v2 plugin declares `permissions` covering every capability
   it declares and may declare `contributes`. The coverage rule is enforced in
   `src/plugins/lifecycle/manifest/manifest-v2.validator.ts:124-154` with stable codes
   `plugin.permission_required` and `plugin.permission_missing`.

2. **Add a typed operation kernel.** An operation is a named pair of typed input and
   output in `PluginOperationMap`, with a declared capability and an explicit set of
   phases (`sdk/plugin/operations.ts:13-57`). At the time of writing the catalog holds one
   entry, `search.query`, with phases `before`, `around`, `after` and capability
   `searchHooks` — the catalog is the place to grow the surface, not a new registry per
   seam. Adding an operation means: extend the map, wrap the core call site, add a
   contract test (`sdk/plugin/operations.ts:13-16`).

3. **Run contributions through `PluginOperationBus` with fixed semantics**
   (`src/system/extensions/plugin.operations.ts:32-239`):

   | Phase    | Order                              | Contract                                                                |
   | -------- | ---------------------------------- | ----------------------------------------------------------------------- |
   | `before` | priority ascending, then plugin id | Receives a frozen clone of the input; may return a replacement.         |
   | `around` | reverse priority, nested           | Receives frozen input and `next()`; may replace the output of `next()`. |
   | `after`  | reverse priority                   | Receives frozen input and frozen output; may replace the output.        |

   Ordering is deterministic because each phase list is sorted by `priority` and then by
   plugin id (`plugin.operations.ts:78-80`); `after` and `around` run in reverse so the
   chain unwinds in the opposite direction (`plugin.operations.ts:184,213`). A plugin may
   register at most one handler per operation and phase; duplicates and over-limit
   registrations fail with `plugin.operation_duplicate` and `plugin.operation_limit`
   (`plugin.operations.ts:63-76`). Every handler call is time-boxed with the configured
   hook timeout (`plugin.operations.ts:43-47,155-159,186-190,216-220`).

4. **Rejection and failure are separate outcomes.** `rejectPluginOperation()` throws a
   typed `PluginOperationRejection` that stops the chain and surfaces as a forbidden
   `plugin.operation_rejected` error carrying operation, phase and plugin id
   (`sdk/plugin/operations.ts:59-69`, `plugin.operations.ts:226-233`). Any other failure
   in `before` or `after` — a timeout included — is logged and skipped so one plugin
   cannot break core work (`plugin.operations.ts:234-236`, matching the hook policy in
   `src/system/extensions/plugin.hooks.ts:62-101`). Every contribution and outcome is to
   be written through the existing best-effort audit path
   (`recordAuditSafe` in `src/services/admin/admin-audit.service.ts:190`), with the plugin
   id, operation id and phase as fields. That audit write is a target, not a behavior
   present in the bus source at the time of writing.

5. **Provide a zero-cost fast path.** When no handler is registered, `run()` calls the
   core `execute` callback directly: no clone, freeze, timeout wrapper or handler loop
   (`plugin.operations.ts:94-105,124-132`). Core call sites must use this runner so that
   an un-extended operation costs one registry lookup and nothing else.

6. **`host.operations` is the main plugin API; `host.hooks.*` remains a compatibility
   alias.** New core seams go through the operation bus. Existing hook points continue to
   register and reject through `pluginHookBus`, and existing plugins keep calling
   `host.hooks.beforeX()` (`docs/plugin-platform.md:90-104`,
   `src/plugins/lifecycle/host/plugin-host.factory.test.ts:231-233`). The SDK host type
   already declares `operations` (`sdk/plugin/types.ts:721`); wiring the server host
   factory (`src/plugins/lifecycle/host/plugin-host.factory.ts:216,353`) to the operation
   bus is implementation work, as is migrating call sites onto the runner.

7. **Add five optional top-level manifest fields, all guarded by v2 semantics.**
   `contributes`, `dependencies`, `conflictsWith`, `provides` and `requires` are declared
   in `sdk/plugin/manifest.ts:32-53,88-97` and format-validated in
   `manifest-v2.validator.ts:206-371`:
   - `contributes` is a declarative, serialisable map of extension points. Its known
     kinds are `operations` (id, phase, optional integer priority), `events`, `providers`,
     `routes`, `jobs`, `ui` and `services`. The map is open by kind, so a future extension
     type does not require a manifest version bump. A declared registration must match
     what the runtime records from `setup()`.
   - `dependencies` lists plugin ids with a version and optional flag; the intended
     loader behavior is topological load order (`sdk/plugin/manifest.ts:49-53,90-91`).
   - `conflictsWith` lists ids that cannot be enabled alongside the plugin. A plugin
     cannot list the same id as both a dependency and a conflict
     (`manifest-v2.validator.ts:321-353`).
   - `provides` / `requires` describe service contracts as `{ id, version }` pairs, so
     plugins can declare what they offer to and need from other plugins
     (`sdk/plugin/manifest.ts:27-30,94-97`).

   Format validation is present; dependency ordering, conflict enforcement and contract
   resolution in the loader are targets, not delivered facts.

8. **Keep version meanings separate.** `apiVersion` is the manifest _shape_ version only.
   Host compatibility is the SDK semver range plus the per-plugin `minServerVersion`
   floor, rechecked on catalog validation and on every boot load
   (`docs/plugin-platform.md:21,52-57`). The catalog's `apiVersion` is its own document
   contract and is not changed by this decision. Unknown top-level manifest fields are
   ignored rather than rejected, so an older server can still read a newer plugin;
   consequently any behavior introduced here must be guarded by `minServerVersion`
   naming the first server release that implements it. Without that guard a plugin would
   silently load without the operation surface it expects.

9. **The trust boundary does not move.** The kernel adds structure and predictability to
   extension points; it does not sandbox plugin code. Installed plugins remain trusted
   in-process code with admin-equivalent capability, and grants remain least privilege,
   not containment. A process or WASM tier still requires the serialisation gate in
   ADR 0009.

## Consequences

### Positive

- Core call sites get one typed seam per operation instead of a growing set of
  one-purpose hooks; the SDK input/output pair tells the plugin author and the call site
  what may be changed.
- Declarative `contributes` makes registrations inspectable before a plugin is enabled,
  which is what an admin grant diff and a future process-isolated tier both need.
- Deterministic order, bounded handler count, timeouts and a distinct rejection outcome
  make behavior reproducible across restarts and across machines, and keep one plugin
  from blocking or corrupting core work.
- The no-contribution fast path keeps the cost of the kernel off un-extended routes.
- Keeping v2 additive avoids a catalog, SDK and plugin migration for a version that has
  not shipped.

### Negative

- The host grows a second extension API alongside hooks and events; call sites must be
  chosen deliberately, and `host.hooks.*` must stay aligned as an alias rather than
  drifting into a separate behavior.
- `before` / `around` / `after` and priority are a contract plugin authors must learn; a
  wrong phase or an out-of-range priority becomes a manifest or registration error.
- Freezing and cloning inputs and outputs costs work on every extended operation and
  limits handlers to structured-clonable values — function-valued candidates stay on hooks.
- A v2 plugin must supply a permission for every capability it declares, which is more
  authoring work than v1 and will reject manifests that previously passed.

### Risks

- The loader-side parts of ADR 0009 (approved grants, consent diff, global stripping,
  enforced quotas) are still targets. Do not describe `permissions` or `contributes` as
  an enforced security boundary until those parts land.
- The operation bus source at the time of writing routes `before` and `after` failures
  through `handleFailure`, but an `around` handler failure propagates to the caller
  (`plugin.operations.ts:203-224`). The failure policy must be made consistent before
  the contract is published.
- Audit emission for operation outcomes is planned but not yet present in the bus;
  without it, rejections are visible in errors but not in the admin audit trail.
- Benchmark evidence for the fast path is not yet collected. No latency number should be
  quoted until it comes from `bun run benchmark`.
- Adding fields to an unreleased SDK still requires the full C → S → W → plugin chain and
  a fresh publication; a late contract change needs a new SDK version (`release-1.4.0.md:9-28`).

## Compatibility

| Surface         | Rule                                                                                                                                                                                                  |
| --------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| v1 plugins      | Omitted `apiVersion` or `1`. Legacy capability behavior; no `permissions` coverage requirement and no `contributes` required. Keep loading.                                                           |
| v2 plugins      | `apiVersion: 2`. Every declared capability needs a permission with a reason; `contributes` is optional. New behavior requires a `minServerVersion` floor.                                             |
| `apiVersion: 3` | Refused with `plugin.api_version_unsupported` (`manifest-v2.validator.ts:60-69`). There is no v3 in 1.4.0.                                                                                            |
| Unknown fields  | Ignored for forward compatibility. Validation reads known keys only (`manifest-v2.validator.ts:39-53`).                                                                                               |
| Host ABI        | SDK semver range (`^1.4.0` in the server at the time of writing) plus `minServerVersion`, checked at catalog validation and boot (`docs/release-1.4.0.md:30-44`, `docs/plugin-platform.md:21,52-57`). |
| Catalog format  | Separate contract, `PLUGIN_CATALOG_API_VERSION = 1`. Do not bump it to match plugin v2.                                                                                                               |
| `host.hooks.*`  | Compatibility alias; existing registrations and rejections keep working. New seams use `host.operations`.                                                                                             |
| Isolation       | Omitted / `"in-process"` only in 1.4.0; `"process"` and `"wasm"` are reserved and refused (`manifest-v2.validator.ts:71-78`).                                                                         |

## Alternatives considered

1. **Introduce `apiVersion: 3` for the kernel.** Rejected: v2 is unreleased, so v3 would
   split a set of plugins that do not exist yet and add a catalog/SDK break for no
   migration benefit. Additive fields plus `minServerVersion` carry the same signal.
2. **Extend `pluginHookBus` with `around` and `after` phases.** Rejected: hooks are keyed
   by candidate name and return the same shape; they have no typed output, priority or
   capability mapping, and widening them would blur the existing before/after split.
3. **An untyped string-keyed operation bus.** Rejected: it removes the compile-time
   input/output contract and pushes call-site validation onto every plugin author. The
   typed map is the point of the kernel.
4. **Allow unlimited contributions and implicit ordering.** Rejected: bounded lists and
   a priority-plus-id sort keep order reproducible and prevent one plugin from starving
   the chain (`plugin.operations.ts:30,71-76,78-80`).
5. **Make v2 `permissions` optional.** Rejected: v2 exists to carry capability consent;
   a v2 plugin that declares capabilities without permissions would bypass the grant
   surface. v1 is the opt-out.
6. **Run handlers in an isolated process now.** Rejected: ADR 0009 shows the child-process
   spike is a fault boundary, not a security boundary, and register-style capabilities
   cannot cross JSON-RPC. `contributes` is a prerequisite for that tier, not a reason to ship it.

## Verification

- SDK: `bun run build`, `bun run lint`, `bun run check-types`, `bun run test` from `sdk/`,
  plus schema/SDK parity for the new fields (`release-1.4.0.md:13-18`). These are contract
  changes and must pass that gate before the server depends on them.
- Server: `bun run format`, `bun run lint` (the gate, types included), `bun run test` from
  `reelvault/`. Validator tests must pin stable codes for duplicate permissions, missing
  coverage, bad contribution kinds/phases, dependency/conflict overlap and malformed
  service contracts (`plugin.manifest.test.ts`, `manifest-v2.validator.ts:206-371`).
- Operation tests, still to land, must assert outcomes with literal inputs and outputs:
  `before` transformation, `around` wrapping, reverse `after` order, equal-priority
  ordering by plugin id, typed rejection as `plugin.operation_rejected`, timeout and
  log-and-skip for a failing handler, one-handler-per-plugin enforcement, the
  no-contribution fast path, and audit records carrying plugin id, operation and phase.
- Compatibility checks: v1 loads with legacy behavior, v2 without permission coverage is
  refused, `apiVersion: 3` and catalog `apiVersion: 2` are refused, and a too-old server
  refuses a plugin at boot on `minServerVersion` (`plugin-platform.md:52-57`). A real
  `host.hooks.*` registration must stay observable through the alias, unsubscribed in `afterEach`.
- Align the `around` failure policy with `before` / `after` before the SDK contract is
  frozen, with a regression test for the chosen policy. Benchmark the no-contribution path
  against the same call site without the runner (`bun run benchmark`); no estimate may be published.
- Acceptance of loader-side grants, consent diff, dependency ordering and the audit write
  belongs to the work packages that implement them, not to this ADR.

## References

- `docs/adr/0009-plugin-runtime.md` — accepted trust model, deferred isolation gate.
- `docs/plugin-platform.md` — manifest v2 fields, capability gate, boot floor, hook/event procedure.
- `docs/release-1.4.0.md` — SDK publication gate and version alignment; 1.4.0 is unreleased.
- `CHANGELOG.md:1026,1053` — 1.4.0 section and the manifest v2 feature entry.
- `sdk/plugin/manifest.ts`, `sdk/plugin/operations.ts`, `sdk/plugin/types.ts` — manifest shape, operation catalog, host API.
- `src/system/extensions/plugin.operations.ts`, `src/system/extensions/plugin.hooks.ts` — operation and hook buses.
- `src/plugins/lifecycle/manifest/manifest-v2.validator.ts`, `src/plugins/lifecycle/host/plugin-host.factory.ts` — validation and host construction.
- `src/plugins/catalog/catalog-manifest.utils.ts` — separate catalog `apiVersion`; `src/services/admin/admin-audit.service.ts` — audit path.
