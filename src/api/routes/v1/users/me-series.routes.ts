import { SeriesProgressResponseSchema, UpNextResponseSchema } from "@reelvault/sdk/common";
import { Elysia, t } from "elysia";

import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { rateLimitMiddleware, routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { BoundedNumeric, commonModel, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { MetadataIdParams } from "@/api/schemas/common/route-params.schema";
import { requireProfileId } from "@/api/utils/access-context.utils";
import { episodeQueueService } from "@/services/playback/queue/episode-queue.service";

/** The active profile's view of one series that is not a saved preference. */
export const meSeriesRoutes = new Elysia({ prefix: "/me/series", tags: ["My Profile & Playback"] })
	.use(commonModel)
	.use(authMiddleware)
	.use(rateLimitMiddleware)
	.guard({ auth: true, profileRequired: true })
	.get(
		"/:metadataId/up-next",
		async ({ params, query, profile }) => ({
			data: await episodeQueueService.getUpNext(params.metadataId, requireProfileId(profile), query.limit ?? 5),
		}),
		{
			rateLimit: routeLimit("series-up-next", 30),
			params: MetadataIdParams,
			query: t.Object({ limit: t.Optional(BoundedNumeric(3, 5, 5)) }),
			response: { ...ROUTE_ERRORS.VALIDATED_NOT_FOUND, 200: UpNextResponseSchema },
			detail: {
				operationId: "getSeriesUpNext",
				summary: "Get a series' up-next episodes",
				description:
					"Next 3–5 episodes of a series in the profile's effective order, starting at the resumed or first unwatched episode; specials and Next Up rules apply.",
			},
		},
	)
	.get(
		"/:metadataId/progress",
		async ({ params, profile }) => await episodeQueueService.getProgress(params.metadataId, requireProfileId(profile)),
		{
			rateLimit: routeLimit("series-progress", 30),
			params: MetadataIdParams,
			response: { 400: "error.response", ...ROUTE_ERRORS.NOT_FOUND, 200: SeriesProgressResponseSchema },
			detail: {
				operationId: "getSeriesProgress",
				summary: "Get a series' watch progress",
				description:
					"Watched and total episode counts, percent and the next/last watched episode of a series for the active profile, in the effective order and excluding specials per policy.",
			},
		},
	);
