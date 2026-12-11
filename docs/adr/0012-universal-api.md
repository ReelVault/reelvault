# ADR 0012 — Universal API: resources, a frozen core and opt-in `include`

- **Status:** Accepted (design; implementation is release 1.7.0)
- **Date:** 2026-12-11
- **Owner:** Server architect
- **Sources:** `src/api/routes/` (450 routes at the time of the decision), `docs/api-design.md`, `docs/migration-1.7.md`, `docs/query-contract.md`, Zalando RESTful API Guidelines, Google AIP-121/122/124/131-136/151/155/158/160/231-235, Microsoft Graph API guidelines, `sdk/` (hand-synced types and client).

## Context

The server was meant to be a general-purpose API: a client picks what to fetch and how, and loads the visible part first. Over time it grew composite routes that return several resources at once, so a client could not avoid downloading data it did not show:

- `GET /bootstrap`, `GET /metadata/:id/details-view`, `GET /playback-sessions/view/:mediaFileId`, `GET /discover`, `GET /admin/dashboard` and `/admin/dashboard-view`.
- The same data under several routes: four batch-status routes, two watched-history prefixes, two merge routes, two global searches.
- Mixed naming: `/me` mixed unrelated topics, bulk routes were named `/bulk`, `/bulk-delete`, `/purge` and `/cancel-all`, growing lists were bare arrays, `/preview` and `/dry-run` routes duplicated real ones.
- Profile state lived under catalog resources (`/metadata/:id/history`, `/metadata/:id/up-next`) and caller-owned collections lived at the top level.

The SDK held the same contract in three hand-synced copies (route schema, `sdk/common` type, client method). A measurement on 2026-12-11 found 147 type workarounds in the app and the website, 79 client methods returning anonymous types and 138 inline `t.Object` in route files, and the history shows a steady stream of "expose ..." commits.

## Decision

1. **An endpoint is a resource, not a view.** No route composes several resources. The composite routes above are removed (D-0..D-29 in the design notes, `docs/migration-1.7.md`).
2. **The default response is a frozen minimum (core).** Adding to core is a breaking change. New data arrives only as a new `include` value or a new field outside core, so a developer is never surprised by a server that starts returning more.
3. **`include` is opt-in.** Two kinds: attribute groups of the same entity, and relations that have their own route, with parity between the two and a 20-item bound. `fields` narrows. There is no other way to grow or shrink a response.
4. **One rule for ownership.** Caller-owned resources live under `/me`; administrator-only resources under `/admin`; a resource read by non-administrators has one path and role-checked writes; `/auth` is a narrow credential-exchange namespace; plugin routes live under `/ext/:pluginId/*`; external lookups under `/lookup/*`.
5. **One style.** Kebab-case plural paths and singular singletons, camelCase properties, `Page<T>` for every collection, `bulk-<verb>` for bulk, `dryRun` instead of `/preview`, `202` plus a resource for slow work, `404` for a missing resource, RFC 9457 errors.
6. **A clean cut in 1.7.0.** No aliases, no old routes. The SDK, the app and the website ship in the same release.
7. **The route schema is the single source for the SDK.** Every request and response schema is named and exported, client methods follow `operationId`, mutations return state, and clients never extract types from the client (K1-K8 in `docs/api-design.md`). A gap audit runs before core is frozen.
8. **OpenAPI is complete.** Every route, parameter, field, enum value and error status is described, and tests, not reviews, enforce it.

## Alternatives rejected

- **A composite endpoint per screen (a BFF inside the server).** Fast for one client, but each new client or screen adds a composite that drifts, and it hides the data it fetches. Rejected: it is the situation this ADR removes.
- **Add shelves to bootstrap.** It would make the app start faster at the cost of a larger, slower first request for every client. The measured slowness was client over-fetching (discover without `sections` or `fields`), not bootstrap.
- **Keep the old routes as aliases for one release.** A clean cut is cheaper while the server is still being polished and all clients are first-party; aliases would be dead weight and a second contract to test.
- **Default `include` values.** A default that changes silently on update is exactly the surprise the frozen core prevents.
- **Everything under `/me` that touches a profile, or nothing under `/me`.** Both fail the ownership test; the rule "a list that is always filtered by its owner" decides.
- **GraphQL.** A different transport and tooling for a problem that `include` and `fields` solve on the existing REST contract.

## Consequences

- Clients compose screens from granular routes and load the visible part first. The cost is more requests, so the release has a rate-limit review and a measured before-and-after (payload bytes, time to the first visible shelf on the TV); a regression on slow Wi-Fi blocks the release.
- Every breaking change is listed in `docs/migration-1.7.md` and the CHANGELOG. Plugin authors lose `/plugins/:id/*` for plugin routes and gain `/ext/:pluginId/*`.
- Core field lists are fixed only after the SDK gap audit, because core can only be narrowed later.
- New routes are reviewed against the checklist in `docs/api-design.md`. A new composite needs a new ADR.
- Deliberate deviations from the guidelines (URL version prefix, camelCase, `200` with per-item results for bulk, the `/auth` namespace) are recorded in `docs/api-design.md`.
