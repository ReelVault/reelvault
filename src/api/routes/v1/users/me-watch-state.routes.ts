import { WatchStateBulkIdsSchema, WatchStateBulkResultSchema } from "@reelvault/sdk/common";
import { Elysia } from "elysia";

import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { rateLimitMiddleware, routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { commonModel, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { assertRouteMediaAccessMany, requireProfileId } from "@/api/utils/access-context.utils";
import { playbackProgressService } from "@/services/playback/progress/playback-progress.service";

/** Bulk watched marks of the active profile: mark media files watched or unwatched. */
export const meWatchStateRoutes = new Elysia({ prefix: "/me", tags: ["My Profile & Playback"] })
	.use(commonModel)
	.use(authMiddleware)
	.use(rateLimitMiddleware)
	.guard({ auth: true, profileRequired: true })
	.post(
		"/watched-history/bulk-create",
		async ({ body, user, profile }) => {
			await assertRouteMediaAccessMany({ user, profile }, body.ids);

			return await playbackProgressService.setWatchStateBulk({ ...body, watched: true }, requireProfileId(profile));
		},
		{
			rateLimit: routeLimit("watch-state-bulk", 30),
			body: WatchStateBulkIdsSchema,
			response: { 400: "error.response", ...ROUTE_ERRORS.NOT_FOUND, 200: WatchStateBulkResultSchema },
			detail: {
				operationId: "bulkCreateMeWatchedHistory",
				summary: "Mark media files watched",
				description:
					"Mark up to 500 media files of the active profile watched (finished, as a single update does). Unknown ids reject the whole request.",
			},
		},
	)
	.post(
		"/watched-history/bulk-delete",
		async ({ body, user, profile }) => {
			await assertRouteMediaAccessMany({ user, profile }, body.ids);

			return await playbackProgressService.setWatchStateBulk({ ...body, watched: false }, requireProfileId(profile));
		},
		{
			rateLimit: routeLimit("watch-state-bulk-delete", 30),
			body: WatchStateBulkIdsSchema,
			response: { 400: "error.response", ...ROUTE_ERRORS.NOT_FOUND, 200: WatchStateBulkResultSchema },
			detail: {
				operationId: "bulkDeleteMeWatchedHistory",
				summary: "Mark media files unwatched",
				description:
					"Mark up to 500 media files of the active profile unwatched; their progress is removed. Unknown ids reject the whole request.",
			},
		},
	);
