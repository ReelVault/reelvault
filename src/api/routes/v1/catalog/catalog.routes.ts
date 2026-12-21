import { CatalogFilterOptionsSchema } from "@reelvault/sdk/common";
import { Elysia, t } from "elysia";

import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { cached } from "@/api/middleware/cache/response-cache.middleware";
import { rateLimitMiddleware, routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { commonModel, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { getCatalogFilterOptions } from "@/services/catalog/catalog-filter-options.service";

/**
 * Group names are checked by the service so an unknown name answers
 * `validation.invalid_filter_group`, not a schema `validation.invalid_request`;
 * the shape mirrors `CatalogFilterOptionsQuerySchema` (one name, repeated names,
 * or a comma-separated list).
 */
const FilterOptionsQuerySchema = t.Object({
	groups: t.Optional(
		t.Union([t.String({ minLength: 1, maxLength: 64 }), t.Array(t.String({ minLength: 1, maxLength: 64 }), { minItems: 1 })]),
	),
});

/** Every block is optional: a `groups` request returns only the blocks it asked for. */
const FilterOptionsResponseSchema = t.Partial(CatalogFilterOptionsSchema);

export const catalogRoutes = new Elysia({ prefix: "/metadata", tags: ["Metadata"] })
	.use(commonModel)
	.use(authMiddleware)
	.use(rateLimitMiddleware)
	.guard({ auth: true })
	.get("/filter-options", async ({ query, profile }) => await getCatalogFilterOptions(query.groups, profile?.id), {
		query: FilterOptionsQuerySchema,
		rateLimit: routeLimit("catalog-filter-options", 30),
		response: { ...ROUTE_ERRORS.VALIDATED, 200: FilterOptionsResponseSchema },
		...cached({ maxAge: 60, private: true }),
		detail: {
			operationId: "getMetadataFilterOptions",
			summary: "Get metadata filter options",
			description:
				"Values and global title counts for every catalog filter, built from the library itself. `groups` keeps only the requested blocks; without it every block is returned. The ratings range honors the active profile's content-rating ceiling; every other block stays global.",
		},
	});
