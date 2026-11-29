import { DiscoverMetadataSchema, DiscoverResponseSchema } from "@reelvault/sdk/common";
import { t } from "elysia";

/**
 * Drift refused: the SDK declares `since`/`generatedAt` as `date-time` strings,
 * while the top-10 service returns `Date` objects. The wire value is the same
 * ISO timestamp, but the TypeBox static types disagree, so the server keeps its
 * own response model until the SDK contract is reconciled with the service.
 */
export const Top10WindowSchema = t.Union([t.Literal("week"), t.Literal("month")]);

export const Top10ResponseSchema = t.Object({
	window: Top10WindowSchema,
	since: t.Date(),
	generatedAt: t.Date(),
	items: t.Array(
		t.Object({
			rank: t.Integer({ minimum: 1 }),
			plays: t.Integer({ minimum: 1 }),
			metadata: DiscoverMetadataSchema,
		}),
	),
});

/**
 * The SDK Discover contract predates the new-content fields, and response
 * validation drops properties a model does not declare. This host model keeps
 * `latestMediaCreatedAt` and `newContent` on every section so the card call-outs
 * work on recommendations, trending and recently added alike.
 */
export const DiscoverResponseWithNewContentSchema = t.Object({
	...DiscoverResponseSchema.properties,
	recentlyAddedMovies: t.Array(DiscoverMetadataSchema),
	recentlyAddedShows: t.Array(DiscoverMetadataSchema),
	recommendations: t.Array(DiscoverMetadataSchema),
	recommendedMovies: t.Optional(t.Array(DiscoverMetadataSchema)),
	recommendedShows: t.Optional(t.Array(DiscoverMetadataSchema)),
	trending: t.Array(DiscoverMetadataSchema),
});
