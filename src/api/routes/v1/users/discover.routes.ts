import { ProjectedResponseSchema } from "@reelvault/sdk";
import {
	DiscoverSectionSchema,
	RandomPickQuerySchema,
	RandomPickSchema,
	Top10QuerySchema,
	Top10ResponseSchema,
	UpcomingPageSchema,
	UpcomingQuerySchema,
} from "@reelvault/sdk/common";
import { Elysia, t } from "elysia";
import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { cached } from "@/api/middleware/cache/response-cache.middleware";
import { rateLimitMiddleware, routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { DiscoverResponseWithNewContentSchema } from "@/api/schemas/catalog/discover.schema";
import { ClampedNumeric, commonModel, FieldsSchema, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { requireProfileId } from "@/api/utils/access-context.utils";
import { discoverService } from "@/services/users/discover/discover.service";
import { pickRandom } from "@/services/users/discover/discover-random.service";
import { discoverTop10Service, TOP10_CACHE_MAX_AGE_SECONDS } from "@/services/users/discover/discover-top10.service";
import { getUpcomingPage } from "@/services/users/discover/discover-upcoming.service";

export const discoverRoutes = new Elysia({
	prefix: "/discover",
	tags: ["Discover"],
})
	.use(commonModel)
	.use(authMiddleware)
	.use(rateLimitMiddleware)
	.model({
		"discover.response": ProjectedResponseSchema(DiscoverResponseWithNewContentSchema),
		"discover.top10.response": ProjectedResponseSchema(Top10ResponseSchema),
	})
	.guard({ auth: true, profileRequired: true })
	.get(
		"/",
		async ({ query, profile, set }) => {
			const result = await discoverService.getDiscoverViewWithMeta(query, profile?.id);
			if (result.stale) set.headers["X-Discover-Stale"] = "1";

			return result.view;
		},
		{
			rateLimit: routeLimit("discover", 30),
			query: t.Composite([
				t.Object({
					limit: t.Optional(ClampedNumeric(1, 50, { default: 10 })),
					sections: t.Optional(t.Array(DiscoverSectionSchema, { minItems: 1, maxItems: 6 })),
				}),
				FieldsSchema,
			]),
			response: { ...ROUTE_ERRORS.AUTH, 200: "discover.response" },
			// The service already caches the per-profile view for 60 s; this caches the
			// rendered body on top so repeat views skip serialization/validation too.
			...cached({ maxAge: 60, private: true }),
			detail: {
				description: "Retrieve items for the home dashboard, including recently added movies and TV shows.",
			},
		},
	)
	.get(
		"/popular",
		({ query, profile }) => discoverTop10Service.getTop10({ ...query, window: query.window ?? "week" }, undefined, profile?.id),
		{
			rateLimit: routeLimit("discover-top10", 30),
			query: Top10QuerySchema,
			response: { ...ROUTE_ERRORS.VALIDATED, 200: "discover.top10.response" },
			...cached({ maxAge: TOP10_CACHE_MAX_AGE_SECONDS, private: true }),
			detail: {
				operationId: "listPopularTitles",
				summary: "List the most played titles",
				description:
					"Server-wide top 10 by completed plays in the trailing week or month, with metadata cards visible to the active profile.",
			},
		},
	)
	.get("/random", ({ query, profile, request }) => pickRandom(query, requireProfileId(profile), request.signal), {
		rateLimit: routeLimit("discover-random", 30),
		query: RandomPickQuerySchema,
		response: { ...ROUTE_ERRORS.VALIDATED_NOT_FOUND, 200: RandomPickSchema },
		detail: {
			description:
				"Pick one playable title or episode from accessible libraries, optionally excluding what the active profile has watched.",
		},
	});

/** The release calendar: movies and episodes by release or air date. */
export const calendarRoutes = new Elysia({ prefix: "/calendar", tags: ["Discover"] })
	.use(commonModel)
	.use(authMiddleware)
	.use(rateLimitMiddleware)
	.guard({ auth: true, profileRequired: true })
	.get("/", ({ query, request, profile }) => getUpcomingPage(query, request.signal, profile?.id), {
		rateLimit: routeLimit("discover-upcoming", 30),
		query: UpcomingQuerySchema,
		response: { ...ROUTE_ERRORS.VALIDATED, 200: UpcomingPageSchema },
		detail: {
			operationId: "listCalendar",
			summary: "Read the release calendar",
			description:
				"Paginated calendar of movies and episodes with release or air dates in a UTC date range, limited to libraries with media for the title.",
		},
	});
