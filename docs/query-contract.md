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
- `nextCursor` is opaque and carries a unique tiebreaker.
- `page` + `cursor` together do **not** currently produce a conflict error. On the keyset-capable sorts (`GET /v1/metadata` with `createdAt` descending and `GET /v1/me/watched-history` with the default `watchedAt` descending) the cursor wins silently, the requested `page`/`offset` is ignored and the response reports `page: 1`. On sorts or routes without keyset support the cursor is refused with `400 validation.cursor_not_supported`. A `400 validation.pagination_mode_conflict` for `cursor` + `page > 1` is planned with the audit-fix work; it is **not implemented in the current code**.
- `limit` defaults to the `api.pagination.defaultLimit` system setting (20 out of the box) with per-resource overrides (24 for universal search and Continue Watching, 50 for several admin listings), max 500 (`serverConstants.api.pagination.maxLimit`); `page` max 100000 (`maxPage`).
- `fields` max 2048 characters; `include` and `facets` max 10 names. ID-list caps vary: the shared SDK `IdListSchema` and bulk refresh/delete accept up to 50, while batch watch-status requests accept up to 500 (`MAX_STATUSES_IDS` in `watchlist.service.ts`; the same 500 cap applies to bulk watch-state and several notification/playback DTOs). `/me/playback-suggestions` trims to 50 ids.

## Parameters

`page`, `limit`, `cursor`, `q`, `fields`, `include`, `sortBy`, `sortOrder`, `facets`. Filters are explicit and typed per resource; there is no generic `filter[field]` syntax. camelCase query keys, typed enums, unknown keys rejected.

Multi-value parameters accept `string | string[]`, repeated keys and comma-separated values; `mode=any|all` selects the combination, and `exclude<Field>Ids` expresses exclusions. The SDK already serializes arrays as repeated keys; the server accepts them. Booleans are only `true`/`false` (`false` means false; `missingTranslation=false` must not lose `NULL`). Dates are ISO 8601 with `from <= to`; bad values produce a stable validation `code`.

## Filters

Shared primitives: `idList`, `boolean`, `dateRange`, `numberRange`, `enum`, `enumList`, `search`, `facet`.

Every filter has a `description` and one entry in the resource's SQL filter map. A test asserts `schemaKeys === mapKeys` so no schema filter lacks a handler and no handler is unreachable. Each filter has a query-plan test: no `SCAN` or `TEMP B-TREE` for an exposed filter. `q` has defined columns per resource; title search uses FTS with a candidate cap, never `LIKE '%...%'`.

## Sort, fields, facets

- `sortBy` is per resource, `sortOrder` is `asc | desc`, and `id` is the deterministic tiebreaker. Keyed/cursor pagination only for sorts with a keyset implementation.
- `fields` is projection; `include` requests computed blocks (`state`, `actions`) and heavy relations. A projection lists every field its consumer reads.
- `facets` returns counts plus an `exhaustive` flag; a facet excludes its own filter.
- `GET /catalog/filter-options` returns values and global counts. There is no service-level cache: `getCatalogFilterOptions()` recomputes on a miss. The route caches the response for **60 seconds** (`cached({ maxAge: 60, private: true })` in `catalog.routes.ts`) and catalog writes/scans invalidate that cached body via the `/v1/catalog` path prefix.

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
