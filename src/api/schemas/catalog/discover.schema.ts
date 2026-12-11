import { DiscoverMetadataSchema, DiscoverResponseSchema } from "@reelvault/sdk/common";
import { t } from "elysia";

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
