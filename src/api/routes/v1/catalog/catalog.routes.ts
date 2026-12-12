import { CatalogFilterOptionsSchema } from "@reelvault/sdk/common";
import { Elysia } from "elysia";
import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { cached } from "@/api/middleware/cache/response-cache.middleware";
import { rateLimitMiddleware, routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { commonModel, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { getCatalogFilterOptions } from "@/services/catalog/catalog-filter-options.service";

export const catalogRoutes = new Elysia({ prefix: "/metadata", tags: ["Metadata"] })
	.use(commonModel)
	.use(authMiddleware)
	.use(rateLimitMiddleware)
	.guard({ auth: true })
	.get("/filter-options", async () => await getCatalogFilterOptions(), {
		rateLimit: routeLimit("catalog-filter-options", 30),
		response: { ...ROUTE_ERRORS.AUTH, 200: CatalogFilterOptionsSchema },
		...cached({ maxAge: 60, private: true }),
		detail: {
			operationId: "getMetadataFilterOptions",
			summary: "Get metadata filter options",
			description: "Values and global title counts for every catalog filter, built from the library itself.",
		},
	});
