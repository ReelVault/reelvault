import {
	MediaFilePreferencesSchema,
	SeriesPreferencesSchema,
	UpdateMediaFilePreferencesBodySchema,
	UpdateSeriesPreferencesBodySchema,
} from "@reelvault/sdk/common";
import { Elysia } from "elysia";

import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { rateLimitMiddleware, routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { commonModel, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { MediaFileIdParams, MetadataIdParams } from "@/api/schemas/common/route-params.schema";
import { assertRouteMediaAccess, requireProfileId } from "@/api/utils/access-context.utils";
import {
	getMediaFilePreferences,
	getSeriesPreferences,
	updateMediaFilePreferences,
	updateSeriesPreferences,
} from "@/services/playback/preferences/profile-preferences.service";

/** The active profile's saved settings for one series and for one media file. */
export const mePreferenceResourceRoutes = new Elysia({ prefix: "/me", tags: ["My Profile & Playback"] })
	.use(commonModel)
	.use(authMiddleware)
	.use(rateLimitMiddleware)
	.guard({ auth: true, profileRequired: true })
	.model({
		"me.series-preferences.response": SeriesPreferencesSchema,
		"me.series-preferences.body": UpdateSeriesPreferencesBodySchema,
		"me.media-file-preferences.response": MediaFilePreferencesSchema,
		"me.media-file-preferences.body": UpdateMediaFilePreferencesBodySchema,
	})
	.get(
		"/series/:metadataId/preferences",
		async ({ params, profile }) => await getSeriesPreferences(params.metadataId, requireProfileId(profile)),
		{
			params: MetadataIdParams,
			response: { 400: "error.response", ...ROUTE_ERRORS.NOT_FOUND, 200: "me.series-preferences.response" },
			detail: {
				operationId: "getSeriesPreferences",
				summary: "Get series preferences",
				description:
					"The active profile's saved settings for one series: specials policy and count, episode order, and subtitle delay in milliseconds (0 when unset). An unknown series, or one above the profile's rating ceiling, answers 404.",
			},
		},
	)
	.patch(
		"/series/:metadataId/preferences",
		async ({ params, body, profile }) => await updateSeriesPreferences(params.metadataId, body, requireProfileId(profile)),
		{
			rateLimit: routeLimit("series-preferences-update", 120),
			params: MetadataIdParams,
			body: "me.series-preferences.body",
			response: { ...ROUTE_ERRORS.VALIDATED_NOT_FOUND, 200: "me.series-preferences.response" },
			detail: {
				operationId: "updateSeriesPreferences",
				summary: "Update series preferences",
				description:
					"Merge-patch: send only the fields to change. `specialsPolicy` is `separate`, `seasonZero` or `hidden`; `order.mode` is `airing`, `dvd`, `absolute` or `manual` (manual needs `episodeIds`); `subtitleDelayMs` is -10000 to 10000, or null to remove it. Returns the stored state. An unknown series, or one above the profile's rating ceiling, answers 404 and stores nothing.",
			},
		},
	)
	.get(
		"/media-files/:mediaFileId/preferences",
		async ({ params, user, profile }) => {
			await assertRouteMediaAccess({ user, profile }, params.mediaFileId);

			return await getMediaFilePreferences(params.mediaFileId, requireProfileId(profile));
		},
		{
			params: MediaFileIdParams,
			response: { 400: "error.response", ...ROUTE_ERRORS.NOT_FOUND, 200: "me.media-file-preferences.response" },
			detail: {
				operationId: "getMediaFilePreferences",
				summary: "Get media-file preferences",
				description: "The active profile's effective subtitle delay in milliseconds for one media file: file override, series value or 0.",
			},
		},
	)
	.patch(
		"/media-files/:mediaFileId/preferences",
		async ({ params, body, user, profile }) => {
			await assertRouteMediaAccess({ user, profile }, params.mediaFileId);

			return await updateMediaFilePreferences(params.mediaFileId, body, requireProfileId(profile));
		},
		{
			rateLimit: routeLimit("media-file-preferences-update", 120),
			params: MediaFileIdParams,
			body: "me.media-file-preferences.body",
			response: { ...ROUTE_ERRORS.VALIDATED, 200: "me.media-file-preferences.response" },
			detail: {
				operationId: "updateMediaFilePreferences",
				summary: "Update media-file preferences",
				description:
					"Merge-patch: `subtitleDelayMs` from -10000 to 10000 saves a file override; null removes it so the file falls back to its series. Returns the effective state.",
			},
		},
	);
