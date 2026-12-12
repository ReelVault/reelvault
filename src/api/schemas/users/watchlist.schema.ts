import {
	HydratedWatchlistItemSchema,
	MetadataWithRelationSchema,
	PaginatedResponseSchema,
	ProjectedResponseSchema,
	WatchlistSchema,
} from "@reelvault/sdk/common";
import { t } from "elysia";

/** Projected list contract — shared by the route model registry and the union below. */
export const watchlistPaginatedSchema = PaginatedResponseSchema(ProjectedResponseSchema(WatchlistSchema));

/** Hydrated list contract — the `?hydrate=true` payload shape. */
export const hydratedWatchlistPaginatedSchema = PaginatedResponseSchema(HydratedWatchlistItemSchema);

/** Hydrated list with a projected card — `?hydrate=true&fields=…` keeps only the requested card fields. */
export const projectedHydratedWatchlistPaginatedSchema = PaginatedResponseSchema(
	t.Composite([WatchlistSchema, t.Object({ metadata: ProjectedResponseSchema(MetadataWithRelationSchema) })]),
);

/**
 * Response union for `GET /me/watchlist`.
 *
 * Order matters: the response pipeline normalizes through the FIRST matching
 * union member, and the deep-partial projected branch also matches hydrated
 * items — with the projected schema first it silently stripped the embedded
 * `metadata` card from every hydrated item. The full hydrated branch is first
 * so a full card is never normalized through the projected branch, and the
 * projected hydrated branch precedes the plain projected branch so the card
 * is not stripped.
 */
export const watchlistResponseSchema = t.Union([
	hydratedWatchlistPaginatedSchema,
	projectedHydratedWatchlistPaginatedSchema,
	watchlistPaginatedSchema,
]);
