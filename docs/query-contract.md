# Query contract (1.4.0 target)

This is the contract to implement for streams A1–A5, not a claim about the current routes. Decision D-002/D-003: one envelope, explicit typed query parameters, no `filter[field]` DSL. The SDK owns the schemas in `sdk/common/` (`common/contract/**` holds the shared primitives); the server generates OpenAPI 3.1 from Elysia and must match it. The full 1.4.0 definition is in the program plan supplied by the operator; this file is the repository copy.

## Envelope

```ts
interface Page<T, F = never> {
	data: T[];
	page: number;
	limit: number;
	total: number;
	totalPages: number;
	nextCursor?: string;
	hasMore: boolean;
	facets?: F;
}

type ListQuery<F, S> = PaginationQuery & CursorQuery & FieldsQuery & IncludeQuery & SearchQuery & FacetQuery & F & S;
```

- One `PageResponseSchema(item, extras?)` in the SDK; server and SDK schemas stay in parity.
- No bare array for a growing list. `hasMore` exists for offset pagination too: `page < totalPages`.
- `total` is a number by default; `null` is allowed only in cursor mode with count explicitly disabled.
- `nextCursor` is opaque and carries a unique tiebreaker. Every catalog list (genres, keywords, companies, collections, people, seasons, episodes) answers it on any page that has a next one — offset or cursor — so a client reads past the 10,000-row offset ceiling by sending it as `cursor`. A cursor follows plain-column sorts; a computed sort answers `400 validation.cursor_unsupported_sort`, and a cursor of a row that no longer exists `400 validation.invalid_cursor`. A projection that leaves `id` out gets it back on cursor pages.
- `page` + `cursor` together: a cursor with `page > 1` is refused with **`400 validation.pagination_mode_conflict`** (`assertPaginationMode()` in `pagination.utils.ts`, enforced by the catalog and watched-history reads). `page: 1` or an omitted `page` alongside a cursor is allowed — it is the first cursor page. On sorts or routes without a keyset implementation a cursor is still refused with `400 validation.cursor_not_supported`.
- `limit` defaults to the `api.pagination.defaultLimit` system setting (20 out of the box) with per-resource overrides (24 for universal search, 12 for Continue Watching, 50 for several admin listings), max 500 (`serverConstants.api.pagination.maxLimit`); `page` max 100000 (`maxPage`). A page whose computed row offset exceeds `api.pagination.maxOffset` (10,000 rows: page 21 at the 500-row cap, page 501 at the default 20) is refused with **`400 validation.pagination_offset_exceeded`** with `params.offset` and `params.maxOffset`. The response shape is unchanged; use `cursor` to read deeper.
- Query-plan note: the offset guard runs in `resolvePageParams()` before Drizzle builds any statement, so a rejected offset never reaches SQLite and never produces an `EXPLAIN QUERY PLAN` with a deep `OFFSET` scan. A test spies on the database client and asserts it is untouched on the rejected path; the keyset seek plans stay on `SEARCH … USING INDEX` with no `SCAN` or `TEMP B-TREE`.
- `fields` max 2048 characters; `include` and `facets` max 10 names. ID-list caps vary: the shared SDK `IdListSchema` and bulk refresh/delete accept up to 50, while batch watch-status requests accept up to 500 (`MAX_STATUSES_IDS` in `watchlist.service.ts`; the same 500 cap applies to bulk watch-state and several notification/playback DTOs). `/me/playback-suggestions` and the batch watch-status route answer `400 validation.id_batch_too_large` past 500 ids instead of trimming.

## Parameters

`page`, `limit`, `cursor`, `q`, `fields`, `include`, `sortBy`, `sortOrder`, `facets`. Filters are explicit and typed per resource; there is no generic `filter[field]` syntax. camelCase query keys, typed enums, unknown keys rejected.

Multi-value parameters accept `string | string[]`, repeated keys and comma-separated values; `mode=any|all` selects the combination, and `exclude<Field>Ids` expresses exclusions. The SDK already serializes arrays as repeated keys; the server accepts them. Booleans are only `true`/`false` (`false` means false; `missingTranslation=false` must not lose `NULL`). Dates are ISO 8601 with `from <= to`; bad values produce a stable validation `code`.

## Filters

Shared primitives: `idList`, `boolean`, `dateRange`, `numberRange`, `enum`, `enumList`, `search`, `facet`.

Every filter has a `description` and one entry in the resource's SQL filter map. A test asserts `schemaKeys === mapKeys` so no schema filter lacks a handler and no handler is unreachable. Each filter has a query-plan test: no `SCAN` or `TEMP B-TREE` for an exposed filter. `q` has defined columns per resource; title search uses FTS with a candidate cap, never `LIKE '%...%'`. On media files, `q` and `fileName` match the file name, path, id, edition, quality tag and source.

Profile-scoped catalog filters (`watchedStatus`, `userRating`, `watchlist`, `lastWatchedFrom`, `lastWatchedTo`) require a selected profile. Without one the request is refused with **`400 catalog.profile_required`** and `params.field` naming the filter, rather than silently dropping the filter and returning the unfiltered catalog. The profile id always comes from the session, never from the query string.

## Sort, fields, facets

- `sortBy` is per resource, `sortOrder` is `asc | desc`, and `id` is the deterministic tiebreaker. Keyed/cursor pagination only for sorts with a keyset implementation.
- A sort must have an index that serves the full `ORDER BY`; a profile-scoped value with no global index is not a public sort. `GET /v1/metadata` therefore refuses `sortBy=lastWatchedAt` with **`400 validation.invalid_request`** while `lastWatchedFrom`/`lastWatchedTo` remain filters. The SDK schema omits the sort.
- `imageTypes` (title lists, comma-separated `poster|backdrop|logo|thumbnail`) keeps only those kinds in the `images` relation, in the database query when `fields` is given and after the load otherwise; an unknown kind is `400 validation.invalid_image_type`.
- `fields` is projection; `include` requests computed blocks (`state`, `actions`) and heavy relations. A projection lists every field its consumer reads.
- **1.7.0 target (`docs/api-design.md`):** the default response is the frozen core of the resource, and `include` is the only way to widen it. An `include` is never on by default, takes at most 10 values and answers `400` for an unknown one. An attribute-group value (`genres`, `cast`, `images`) is part of the resource schema; a relation value (`mediaFiles`, `seasons`, `similar`, `scan`) returns what its own route returns, limited to the first 20 items with `hasMore`. `include=state` returns one object (`watchlist`, `watched`, `progress`, `rating`, a `history` summary) on titles, episodes and media files, in lists and in details. `include=actions` returns the actions the caller may run on a title, file, library or collection. `fields` narrows core plus the requested includes (at most 2048 characters, depth 4). The allowed values per resource are in the table in `docs/api-design.md`.
- **1.7.0 target:** an `ids` filter (at most 50) on `/metadata`, `/episodes` and `/media-files` returns a normal `Page<T>`; it replaces the batch status routes. A risky route takes `dryRun: true` in its body instead of a `/preview` route, and a bulk route is `POST /resources/bulk-<verb>` with per-item results.
- `facets` returns counts plus an `exhaustive` flag; a facet excludes its own filter.
- `GET /metadata/filter-options` (it replaced `GET /catalog/filter-options` in 1.7.0 and also carries the status values of the removed `/metadata/statuses`) returns values and global counts. The values are global and served from a service-level cache shared by every viewer: it stays fresh for 5 minutes, a catalog or library write marks it stale, and up to 15 minutes the previous values are served while one background refresh runs. The one exception is the `ratings` numeric range: when a profile is active, it honors that profile's content-rating ceiling so a restricted profile is not offered a range built only from hidden titles; every other block stays global. The route caches the response for **60 seconds** (`cached({ maxAge: 60, private: true })` in `catalog.routes.ts`) and catalog writes/scans invalidate that cached body via the `/v1/metadata` path prefix. These two expensive reads have a dedicated per-route budget of **30 requests per minute** (`routeLimit("catalog-filter-options", 30)` and `routeLimit("metadata-facets", 30)`); exceeding it returns `429 rate_limit.exceeded` with a `retry-after` header.

## Errors

Error responses are additive RFC 9457 with `Content-Type: application/problem+json`:

```json
{
	"type": "https://reelvault.org/problems/library.not_found",
	"title": "Not Found",
	"status": 404,
	"detail": "The requested resource was not found.",
	"instance": "/v1/libraries/...",
	"statusCode": 404,
	"code": "library.not_found",
	"params": { "id": "..." },
	"requestId": "...",
	"details": [{ "path": "/name", "message": "..." }],
	"errors": [{ "pointer": "/name" }]
}
```

`detail`, `title` and `status` are status-derived; `errors` (on validation failures) carries
validation pointers/parameter names. `statusCode`, `code`, `params` stay for compatibility. `title` is English; the client translates it. Every user-facing error carries `code` and `params`; the message is for logs.
