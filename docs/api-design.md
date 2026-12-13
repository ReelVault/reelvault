# HTTP API design (1.7.0)

**Status:** agreed design for 1.7.0. The routes below are the target, not a description of the current server. Until the release is cut, `docs/migration-1.7.md` maps every current route to its target, and `docs/query-contract.md` holds the query and envelope contract. Decision record: `docs/adr/0012-universal-api.md`.

Sources: Zalando RESTful API Guidelines, Google API Improvement Proposals (AIP-121, 122, 124, 131-136, 151, 155, 158, 160, 231-235), Microsoft Graph API guidelines, and the contract the server already ships.

## Principles

| #   | Principle                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| S1  | **An endpoint is a resource, not a view.** No route assembles several resources. Names such as `bootstrap`, `*-view`, `dashboard` and `details-view` are not allowed.                                                                                                                                                                                                                                                                                                                                                                                                     |
| S2  | **The default response is a frozen minimum ("core").** Every resource lists its core fields in the OpenAPI description. Adding a field to core is a breaking change (major version and an ADR). The server never widens a default response; new data arrives as a new `include` value or a new field outside core.                                                                                                                                                                                                                                                        |
| S3  | **`include` is opt-in and off by default.** Two kinds of value: (a) an _attribute group_ of the same entity (`genres`, `companies`, `cast`, `externalIds`, `images`), which has no route of its own and is part of the resource schema outside core; (b) a _relation_ that has its own route (`mediaFiles`, `seasons`, `similar`, `scan`, `health`), where `include=x` returns exactly what the route `x` returns, limited to the first 20 items with `hasMore`. At most 10 values per request. An unknown value is `400`. No `include` joins data of unrelated entities. |
| S4  | **`fields` narrows.** It selects from core plus the requested includes. At most 2048 characters, depth 4. No `fields` means the full core.                                                                                                                                                                                                                                                                                                                                                                                                                                |
| S5  | A response grows only through `include` and shrinks only through `fields`. There is no third mechanism.                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |

## Addresses

- Prefix `/v1`. Path segments are **kebab-case**. Collections are plural (`/media-files`); singletons are singular (`/me`, `/settings`, `/announcement`). No trailing slash, no empty segment, no verb in a resource name.
- JSON properties and query parameters are **camelCase**. This follows the shipped contract and Google and Microsoft; it deviates from Zalando's snake_case on purpose.
- The id goes in the path; filters and options go in the query. Nesting is at most three levels below the root (`/me/series/:id/preferences` has three). A globally addressable collection is flat and a relation is a filter (`/metadata?companyId=`).
- A resource has one canonical parent (AIP-124). A many-to-many relation is a filter, not a nesting.
- **`/me`** is the alias for the signed-in principal (AIP-122, Graph). Everything under it belongs to the caller and means nothing to anyone else: identity, sessions, profiles, preferences, title state, playlists, downloads, notifications. Test: the list of such a resource is always filtered by its owner. The catalog (titles, people, files) is global and never lives under `/me`; user state joins the catalog through `include=state`.
- **`/admin`** holds resources and operations that exist only for administrators. A resource that non-administrators also read has one path and role-checked writes (`/libraries`, `/collections`, `/providers`, `/profile-policies`).
- **`/auth`** is a narrow credential-exchange namespace, the counterpart of an OAuth token endpoint: login, registration, quick connect, two-factor verification at sign-in, external providers. It is the one documented RPC exception. Managing sessions or the account is a resource under `/me`.
- **`/ext/:pluginId/*`** carries the routes a plugin defines. Core owns nothing there.
- **`/lookup/*`** queries external providers, not the local database (`/lookup/metadata`, `/lookup/subtitles`).

## Methods

| Method   | Meaning                                                                                                       |
| -------- | ------------------------------------------------------------------------------------------------------------- |
| `GET`    | Read. No side effects, cacheable.                                                                             |
| `POST`   | Create a collection member, or run an _action_ (see below).                                                   |
| `PUT`    | Set a whole resource under a known key, or a singleton. Idempotent (`PUT /me/watchlist/:metadataId`).         |
| `PATCH`  | Partial change (JSON Merge Patch). State that an attribute can express changes with `PATCH`, not with a verb. |
| `DELETE` | Remove. Idempotent, no body.                                                                                  |

## Actions, bulk, dry run, asynchronous work

- An **action** (`POST /resource/:id/<verb>`) exists only when the change cannot be expressed as state: `refresh`, `rematch`, `cancel`, `retry`, `run`, `rotate`, `reassign`, `verify`. The verb is kebab-case with no preposition. A `GET` never has a side effect.
- **Bulk:** `POST /resources/bulk-<verb>` with `{ ids[] }` (limit stated per route, 50 by default, 500 for watch state and trickplay) and the response `{ results: [{ id, status, error? }] }`. Verbs: `create`, `update`, `delete`, `refresh`, `cancel`, `retry`, `revoke`, `scan`, `generate`, `run`, `reload`. `bulk-update` takes `{ ids, patch }`. It replaces `/bulk`, `/purge` and `/cancel-all`. Zalando prescribes `207`; the server keeps `200` with per-item results, as before.
- **Dry run:** `dryRun: true` in the body of the real route. There are no `/preview` or `/dry-run` routes. The response has the same shape and nothing changes. The one exception is `GET .../auto-delete/preview`, a pure read of what an automatic task would do, which has no manual route to carry the flag.
- **Asynchronous work:** an operation that takes more than a few seconds answers `202` with a `Location` header pointing at a resource: `/admin/operations/:id`, or a domain resource such as `/libraries/:id/scan`. Errors that stop the work from starting are ordinary RFC 9457 errors.
- **Idempotency:** `PUT` and `DELETE` are idempotent by definition. A creating `POST` may accept an `Idempotency-Key` header (AIP-155) where clients retry (downloads, playback sessions).

## Lists, filters, sorting

- Every collection returns `Page<T>` (`data, page, limit, total, totalPages, nextCursor?, hasMore, facets?`). No bare array, including small lists (AIP-158: add pagination from the start).
- Filters are typed parameters (`type`, `libraryId`, `ids` up to 50, `q`, `from`/`to`). `sortBy` and `sortOrder`. Cursor pagination for large collections. Details in `docs/query-contract.md`.
- The root of every body is an object; ids are strings; dates are RFC 3339; enum values are camelCase strings.

## Errors and status codes

RFC 9457 `application/problem+json` everywhere. `400` validation, `401` no session, `403` not allowed (or `404` when `403` would reveal that the resource exists), `404`, `409` state conflict, `412` for `If-Match`, `429` with `Retry-After`. `422` is not used. Creation answers `201` with `Location`. No content answers `204`. **A missing resource is `404`, never `200` with `null`.**

## Versioning

The `/v1` prefix stays. Release 1.7.0 is a clean cut: no aliases and no old routes, and the SDK, the app and the website ship together. From then on: changing core is a major change; a new field outside core, a new `include` value or a new route is a minor change. A later deprecation carries `Deprecation` and `Sunset` headers. Deliberate deviations from the guidelines: the `/v1` URL prefix (Zalando prefers media-type versioning), camelCase, `200` with per-item results for bulk, and the `/auth` namespace.

## `include` values

The exact core field list of each resource is fixed in its OpenAPI schema description. Core means identifier, type, title or name, and what a card or a row needs, without relations.

| Resource                                         | `include` values                                                                                                                                                                                                                   |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/metadata`, `/metadata/:id`                     | `state`, `actions`, `images`, `genres`, `companies`, `keywords`, `cast`, `crew`, `collection`, `collections`, `rating`, `seasons`, `mediaFiles`, `similar`, `externalIds` (list: `state`, `actions`, `images`, `genres`, `rating`) |
| `/episodes`, `/episodes/:id`                     | `state`, `actions`, `mediaFiles`, `images`                                                                                                                                                                                         |
| `/people`, `/people/:id`                         | `image`                                                                                                                                                                                                                            |
| `/media-files`, `/media-files/:id`               | `state`, `actions`, `streams`, `artifacts`, `chapters`                                                                                                                                                                             |
| `/seasons/:id`                                   | `episodes`, `images`                                                                                                                                                                                                               |
| `/libraries`, `/libraries/:id`                   | `actions`, `scan`, `health`, `paths`                                                                                                                                                                                               |
| `/collections/:id`                               | `actions`, `images`, `providers`, `metadataCount`                                                                                                                                                                                                                |
| `/playback-sessions/:id`                         | `transcode`, `diagnostics`                                                                                                                                                                                                         |
| `/playback-sessions/view/:mediaFileId`           | `episode`, `markers`, `subtitles`, `progress`, `nextEpisode`, `actions`, `chapters`, `subtitleDelayMs`, `segments`, `segmentModes`                                                                                                 |
| `/discover/recommendations`                      | `state`, `reasons`, `images`, `genres`                                                                                                                                                                                             |
| `/discover/trending`, `/discover/recently-added` | `state`, `images`, `genres`                                                                                                                                                                                                        |
| `/discover/popular`                              | `state`, `images`, `genres`                                                                                                                                                                                                        |
| `/me/profiles/:id`                               | `preferences`                                                                                                                                                                                                                      |
| `/me/ratings`                                    | `metadata`                                                                                                                                                                                                                         |
| `/me/watched-history`                            | `metadata`, `episode`, `season`, `backdrop`                                                                                                                                                                                        |
| `/me/playback-progress`                          | `fileProgress`, `episodes`                                                                                                                                                                                                         |
| `/me/playlists/:playlistId/items`                | `metadata`, `state`                                                                                                                                                                                                                |
| `/me/downloads`                                  | `display`                                                                                                                                                                                                                          |
| `/admin/users/:id`                               | `profiles`, `sessions`                                                                                                                                                                                                             |
| `/admin/plugins/:id`                             | `contributions`, `config`, `grant`                                                                                                                                                                                                 |

`include=state` returns one `state` object: `watchlist`, `watched`, `progress`, `rating` and a `history` summary. `include=actions` returns the actions the caller may run. Both are off by default. The discover lists' rows are the title core by default; `images`/`genres` add those fragments and `reasons` (recommendations only) adds page-level reasons.

A resource without a row here has no prunable relation: its documented response is its core. Narrowing any of them is a contract change that needs an owner decision and a new `include` value here first.

## OpenAPI and documentation

The contract lives in one place: the route schemas (TypeBox). OpenAPI and the reference documentation are generated from them; hand-written docs hold rules and guides, not field lists.

Every route in OpenAPI has:

| Element       | Requirement                                                                                                                                                                                                                                                                             |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `operationId` | Stable and unique, equal to the SDK method (`<resource><Verb>`, for example `metadataList`, `meWatchlistPut`).                                                                                                                                                                          |
| `tags`        | Exactly one domain tag.                                                                                                                                                                                                                                                                 |
| `summary`     | One imperative sentence, no full stop.                                                                                                                                                                                                                                                  |
| `description` | What the route does; who may call it (public, session, admin role, API key); what it returns by default (core); each `include` value and what it adds; side effects; idempotency; limits (maximum ids, file size, rate limit); whether it is asynchronous and where to read the result. |
| parameters    | Each has a `description`, type, default, range and `example`.                                                                                                                                                                                                                           |
| bodies        | Each schema and field has a `description`; required and optional are explicit; a typical `example`, and a `dryRun` example where the route supports it.                                                                                                                                 |
| responses     | Every status has a schema: 2xx and `400`, `401`, `403`, `404`, `409`, `429` (with `Retry-After`) as `application/problem+json` with an example; `202` with `Location`.                                                                                                                  |
| `security`    | Per route. No entry means public, and that is stated.                                                                                                                                                                                                                                   |
| enums         | Every value has a description.                                                                                                                                                                                                                                                          |
| `include`     | An enum of allowed values, each described together with the schema of the fragment it adds.                                                                                                                                                                                             |

Shared schemas have their own names and descriptions in `components`: `Page`, `Problem`, `BulkResult`, `State`, `Actions`, and each resource in its core form.

Quality gates (tests, not reviews):

- A test over the generated spec fails when a route lacks `operationId`, `tags`, `summary`, a `description` of the minimum length, a described parameter or field, error schemas or `security`.
- A test checks that `operationId` values are unique, stable and equal to the SDK method names.
- A snapshot test of the spec: a change to core or a removed route needs a deliberate snapshot update and a CHANGELOG entry.
- A parity test for relation includes against their routes, and a test that without `include` the response is exactly core.
- An OpenAPI lint rule runs inside `bun run lint`.
- A coverage test compares the table in `docs/migration-1.7.md` with the real router: no old route without an entry, no new route without a description.

## SDK and types

The same contract existed in three hand-synced copies: the server route schema, the type in `sdk/common` and the client method with its own return type. Every change needed three edits, and something always drifted. The rules below make the route schema the single source.

| #   | Rule                                                                                                                                                                                                                                                                                                                                                       | Enforcement                                                                                                                                              |
| --- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| K1  | **No anonymous schema.** Body, query, params and every response are a named schema with an `$id` defined in `sdk/common` and exported under the same name as its `Static` type. A nested object with fields (a list item, `facets`, `state`, `actions`, a bulk item result) is named too. Enums are exported as a union and as a constant array of values. | A test walks the Elysia route table and the generated OpenAPI; a schema or nested object without `$id` fails.                                            |
| K2  | **Every named schema is exported from the SDK's public entry**, with a type of the same name.                                                                                                                                                                                                                                                              | `tests/public-exports.test.ts` checks one export per `$id`; `knip` finds unused and missing ones.                                                        |
| K3  | **Client methods follow operations.** Request and response types and paths are generated from OpenAPI (`operationId` to method). By hand remains only a thin layer: grouping into resources, page iterators, file upload, caching. A method never has its own return type.                                                                                 | A two-way test: every `operationId` has a method and every method has an `operationId`. A generated artifact that differs from the spec fails the build. |
| K4  | **A mutation returns state, not `{ success }`.** A creating `POST` returns `201` and the resource (core); `PUT` and `PATCH` return the resource after the change; `DELETE` returns `204`; an action returns its result (`BulkResult`, an operation). `SuccessResponse` stays only where there is no resource to return.                                    | A contract test per mutating route.                                                                                                                      |
| K5  | **The server returns what a client needs, in core or in an `include`.** List items are complete enough to draw a card or a row without a second request. A child resource carries its foreign keys (`libraryId`, `metadataId`, `seasonId`). Every list has `total`.                                                                                        | The gap audit below, and a test that core holds no relations.                                                                                            |
| K6  | **Clients do not extract types from the client.** `ReturnType<typeof client.x>`, `Awaited<...>` and `Parameters<...>` on the SDK are not allowed in the app and the website; they import the named type.                                                                                                                                                   | A lint rule or a grep test in both repositories.                                                                                                         |
| K7  | **Bundle boundary.** Types generated from OpenAPI go into a type-only entry with no TypeBox or Elysia in the browser (the 1.6.1 fix); runtime schemas stay for the server and plugins.                                                                                                                                                                     | `tests/client-bundle.test.ts`.                                                                                                                           |
| K8  | **The SDK changes only for new features.** A new route means a new named schema and a regeneration. New data on an existing resource means a new `include` value or a new field outside core, with no client change beyond regenerating the types. The SDK version and `apiContractVersion` move together.                                                 | Pipeline: a spec change without a regenerated SDK fails.                                                                                                 |

**Gap audit before core is frozen.** Core can only be narrowed later, so gaps must be found first. (1) Collect every type workaround in the app and the website (`ReturnType`, `Awaited`, `Parameters` and indexed-access type picks; 147 on 2026-12-11) and every inline type in the client and the routes (79 client methods return an anonymous type; 138 `t.Object` in route files). Classify each: missing named type, missing field, missing `include`, or a client bug. (2) Walk the history of "expose ..." commits in the SDK for repeating gaps. (3) For each route write down what the client must know after the response (linked ids, state, counters) and check that it is in core or an `include`. (4) Resolve every gap with a named type, a core field or an `include`. Only then are the core lists frozen.

Open technical points: the generator for types and client (candidates: `openapi-typescript`, or an own generator over `operationId`) must be checked against TypeBox `$id` and `$ref` output and against K7; whether the generated artifact is versioned in the SDK repository (like `generated/plugin-contract.json`) or built only at build time; the plugin contract `generated/plugin-contract.json` is reviewed against K1 and K2.

## Where a new route goes

1. Does it describe something that belongs to the caller and is meaningless to anyone else? Put it under `/me`.
2. Does it exist only for administrators? Put it under `/admin`. If non-administrators also read it, it is one resource with role-checked writes.
3. Is it a credential exchange? Only then does it go under `/auth`.
4. Does it query an external provider? `/lookup/*`.
5. Is it a plugin-defined route? `/ext/:pluginId/*`.
6. Otherwise it is a catalog or system resource at the top level.

Review checklist for a new route: it is a noun; it returns exactly one resource (core by default); extra data is an `include` with a description; a list returns `Page<T>`; a mutation returns state; a bulk route is `bulk-<verb>` with a limit; a risky route accepts `dryRun`; slow work answers `202`; every schema is named and exported; OpenAPI has a description for the route, each parameter and each field; a CHANGELOG entry exists.
