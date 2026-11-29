import { Elysia } from "elysia";
import { authMiddleware } from "@/api/middleware/auth.middleware";
import { rateLimitMiddleware } from "@/api/middleware/rate-limit.middleware";
import { commonModel, ROUTE_ERRORS } from "@/api/schemas/common.schema";
import { MediaFileIdParams, MetadataIdParams } from "@/api/schemas/route-params.schema";
import {
	MediaSubtitleDelayResponseSchema,
	SeriesSubtitleDelayResponseSchema,
	SubtitleDelayBodySchema,
} from "@/api/schemas/subtitle-delay.schema";
import { assertRouteMediaAccess, requireProfileId } from "@/api/utils/access-context.utils";
import { subtitleDelayService } from "@/services/playback/subtitle-delay.service";

/** Profile-scoped subtitle timing under the existing series/media preference paths. */
export const subtitleDelayRoutes = new Elysia({ prefix: "/me", tags: ["My Profile & Playback"] })
	.use(commonModel)
	.use(authMiddleware)
	.use(rateLimitMiddleware)
	.model({
		"me.subtitle-delay.body": SubtitleDelayBodySchema,
		"me.media-subtitle-delay.response": MediaSubtitleDelayResponseSchema,
		"me.series-subtitle-delay.response": SeriesSubtitleDelayResponseSchema,
	})
	.guard({ auth: true, profileRequired: true })
	.get(
		"/series-preferences/:metadataId/subtitle-delay",
		async ({ params, profile }) => await subtitleDelayService.getSeries(params.metadataId, requireProfileId(profile)),
		{
			params: MetadataIdParams,
			response: { ...ROUTE_ERRORS.AUTH, 200: "me.series-subtitle-delay.response" },
			detail: { description: "Get the active profile's saved subtitle delay in milliseconds for one series (0 when unset)." },
		},
	)
	.put(
		"/series-preferences/:metadataId/subtitle-delay",
		async ({ params, body, profile }) => await subtitleDelayService.setSeries(params.metadataId, body.delayMs, requireProfileId(profile)),
		{
			params: MetadataIdParams,
			body: "me.subtitle-delay.body",
			response: { ...ROUTE_ERRORS.VALIDATED, 200: "me.series-subtitle-delay.response" },
			detail: {
				description:
					"Save the active profile's subtitle delay for a series, from -10000 to 10000 ms. Files without their own delay inherit it.",
			},
		},
	)
	.delete(
		"/series-preferences/:metadataId/subtitle-delay",
		async ({ params, profile }) => await subtitleDelayService.resetSeries(params.metadataId, requireProfileId(profile)),
		{
			params: MetadataIdParams,
			response: { ...ROUTE_ERRORS.AUTH, 200: "me.series-subtitle-delay.response" },
			detail: { description: "Remove the series subtitle delay so its files fall back to no shift." },
		},
	)
	.get(
		"/media-files/:mediaFileId/subtitle-delay",
		async ({ params, user, profile }) => {
			await assertRouteMediaAccess({ user, profile }, params.mediaFileId);

			return await subtitleDelayService.getForFile(params.mediaFileId, requireProfileId(profile));
		},
		{
			params: MediaFileIdParams,
			response: { ...ROUTE_ERRORS.NOT_FOUND, 200: "me.media-subtitle-delay.response" },
			detail: { description: "Get the effective subtitle delay in milliseconds for one media file: file override, series or 0." },
		},
	)
	.put(
		"/media-files/:mediaFileId/subtitle-delay",
		async ({ params, body, user, profile }) => {
			await assertRouteMediaAccess({ user, profile }, params.mediaFileId);

			return await subtitleDelayService.setForFile(params.mediaFileId, body.delayMs, requireProfileId(profile));
		},
		{
			params: MediaFileIdParams,
			body: "me.subtitle-delay.body",
			response: { ...ROUTE_ERRORS.VALIDATED, 200: "me.media-subtitle-delay.response" },
			detail: { description: "Save the active profile's subtitle delay for one media file, from -10000 to 10000 ms." },
		},
	)
	.delete(
		"/media-files/:mediaFileId/subtitle-delay",
		async ({ params, user, profile }) => {
			await assertRouteMediaAccess({ user, profile }, params.mediaFileId);

			return await subtitleDelayService.resetForFile(params.mediaFileId, requireProfileId(profile));
		},
		{
			params: MediaFileIdParams,
			response: { ...ROUTE_ERRORS.NOT_FOUND, 200: "me.media-subtitle-delay.response" },
			detail: { description: "Remove a file's subtitle delay so it falls back to its series or to no shift." },
		},
	);
