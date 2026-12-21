import { EpisodeNeighborsResponseSchema } from "@reelvault/sdk/common";
import { Elysia } from "elysia";

import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { rateLimitMiddleware, routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { commonModel, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { EpisodeIdParams } from "@/api/schemas/common/route-params.schema";
import { requireProfileId } from "@/api/utils/access-context.utils";
import { episodeQueueService } from "@/services/playback/queue/episode-queue.service";

/** The previous and next episode of one episode in the active profile's effective order. */
export const episodeNeighborsRoutes = new Elysia({ prefix: "/episodes", tags: ["Episodes"] })
	.use(commonModel)
	.use(authMiddleware)
	.use(rateLimitMiddleware)
	.guard({ auth: true, profileRequired: true })
	.get(
		"/:episodeId/neighbors",
		async ({ params, profile }) => await episodeQueueService.getNeighborsOfEpisode(params.episodeId, requireProfileId(profile)),
		{
			rateLimit: routeLimit("episode-neighbors", 30),
			params: EpisodeIdParams,
			response: { 400: "error.response", ...ROUTE_ERRORS.NOT_FOUND, 200: EpisodeNeighborsResponseSchema },
			detail: {
				operationId: "getEpisodeNeighbors",
				summary: "Get an episode's neighbors",
				description:
					"Previous and next episode in the profile's effective order, across season boundaries and excluding specials per policy, with saved resume positions.",
			},
		},
	);
