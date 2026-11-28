import { PageResponseSchema, ProjectedResponseSchema, SearchResultSchema, UniversalSearchFiltersSchema } from "@reelvault/sdk/common";
import { Elysia } from "elysia";
import { authMiddleware } from "@/api/middleware/auth.middleware";
import { rateLimitMiddleware, routeLimit } from "@/api/middleware/rate-limit.middleware";
import { cached } from "@/api/middleware/response-cache.middleware";
import { commonModel, ROUTE_ERRORS } from "@/api/schemas/common.schema";
import { searchUniversal } from "@/services/catalog/universal-search.service";

/** `fields` may omit card properties, so response validation uses the SDK's deep-partial projection. */
const ProjectedSearchPageSchema = PageResponseSchema(ProjectedResponseSchema(SearchResultSchema));

export const searchRoutes = new Elysia({ prefix: "/search", tags: ["Search"] })
	.use(commonModel)
	.use(authMiddleware)
	.use(rateLimitMiddleware)
	.guard({ auth: true })
	.get("/", async ({ query }) => await searchUniversal(query), {
		rateLimit: routeLimit("universal-search", 120),
		query: UniversalSearchFiltersSchema,
		response: { ...ROUTE_ERRORS.VALIDATED, 200: ProjectedSearchPageSchema },
		...cached({ maxAge: 30, private: true }),
		detail: {
			description: "Search movies, TV shows, people, collections, genres, keywords and companies in one ranked, paginated page.",
		},
	});
