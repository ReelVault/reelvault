import { PageResponseSchema, SearchResultSchema, UniversalSearchFiltersSchema } from "@reelvault/sdk/common";
import { Elysia, t } from "elysia";

import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { cached } from "@/api/middleware/cache/response-cache.middleware";
import { rateLimitMiddleware, routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { commonModel, projectedResponseSchema, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { searchUniversal } from "@/services/catalog/universal-search.service";

const SearchPageSchema = PageResponseSchema(projectedResponseSchema(SearchResultSchema));

/**
 * The SDK's `types` field uses a transform that throws inside Elysia before the
 * handler runs, turning a bad value into a 500. Validate the raw shape here and
 * let the service return a stable validation code for unknown kinds.
 */
const UniversalSearchQuerySchema = t.Object({
	...UniversalSearchFiltersSchema.properties,
	types: t.Optional(t.Union([t.String({ maxLength: 512 }), t.Array(t.String({ maxLength: 64 }), { maxItems: 12 })])),
});

export const searchRoutes = new Elysia({ prefix: "/search", tags: ["Search"] })
	.use(commonModel)
	.use(authMiddleware)
	.use(rateLimitMiddleware)
	.guard({ auth: true, profileUnlessOpenAccount: true })
	.get("/", async ({ query, profile }) => await searchUniversal(query, profile?.id), {
		rateLimit: routeLimit("universal-search", 120),
		query: UniversalSearchQuerySchema,
		response: { ...ROUTE_ERRORS.VALIDATED, 200: SearchPageSchema },
		...cached({ maxAge: 30, private: true }),
		detail: {
			operationId: "getSearch",
			summary: "Search movies, TV shows, people, collections, genres, keywords and companies in one ranked, paginated page",
			description: "Search movies, TV shows, people, collections, genres, keywords and companies in one ranked, paginated page.",
		},
	});
