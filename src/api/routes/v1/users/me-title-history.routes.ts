import { AddTitleHistoryEntrySchema, TitleHistoryQuerySchema, TitleHistoryResponseSchema } from "@reelvault/sdk/common";
import { Elysia, t } from "elysia";

import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { rateLimitMiddleware, routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { commonModel, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { MetadataIdParams } from "@/api/schemas/common/route-params.schema";
import { requireProfileId } from "@/api/utils/access-context.utils";
import { actorContext } from "@/api/utils/audit-context.utils";
import { titleHistoryService } from "@/services/users/history/title-history.service";

/** The active profile's viewings of one title, with the play counters of that title. */
export const meTitleHistoryRoutes = new Elysia({ prefix: "/me/title-history", tags: ["My Profile & Playback"] })
	.use(commonModel)
	.use(authMiddleware)
	.use(rateLimitMiddleware)
	.guard({ auth: true, profileRequired: true })
	.get(
		"/:metadataId",
		async ({ params, query, profile }) => await titleHistoryService.getHistory(params.metadataId, requireProfileId(profile), query),
		{
			params: MetadataIdParams,
			query: TitleHistoryQuerySchema,
			response: { 400: "error.response", ...ROUTE_ERRORS.NOT_FOUND, 200: TitleHistoryResponseSchema },
			detail: {
				operationId: "getTitleHistory",
				summary: "List a title's viewings",
				description:
					"Recent viewings of a title for the active profile, newest first, with its play count and first/last played dates. `from`/`to` are inclusive ISO bounds; `includeEpisodes=true` keeps episode numbers on the rows.",
			},
		},
	)
	.post(
		"/:metadataId",
		async ({ params, body, profile, user, request, set }) => {
			await titleHistoryService.addViewing(params.metadataId, body, requireProfileId(profile), actorContext({ user, request }));
			set.status = 204;

			return null;
		},
		{
			rateLimit: routeLimit("title-history-add", 30),
			params: MetadataIdParams,
			body: AddTitleHistoryEntrySchema,
			response: { ...ROUTE_ERRORS.VALIDATED_NOT_FOUND, 204: t.Null() },
			detail: {
				operationId: "addTitleViewing",
				summary: "Record a viewing",
				description:
					"Record a completed viewing for the active profile, optionally with a past `watchedAt` and a media file or episode of this title. Repeating the same profile, title, day and media file is a no-op.",
			},
		},
	);
