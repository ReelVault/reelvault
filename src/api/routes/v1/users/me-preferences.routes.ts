import { MediaSubtitleDelayResponseSchema, SeriesSubtitleDelayResponseSchema, SubtitleDelayBodySchema } from "@reelvault/sdk/common";
import { Elysia } from "elysia";
import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { rateLimitMiddleware, routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { commonModel, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { MediaFileIdParams, MetadataIdParams } from "@/api/schemas/common/route-params.schema";
import {
	NextUpMaxAgeBodySchema,
	NextUpMaxAgeResultSchema,
	NextUpRejectionResultSchema,
	NextUpRewatchResultSchema,
	NextUpRulesSchema,
} from "@/api/schemas/playback/next-up-rules.schema";
import { assertRouteMediaAccess, requireProfileId } from "@/api/utils/access-context.utils";
import { subtitleDelayService } from "@/services/playback/preferences/subtitle-delay.service";
import { nextUpRulesService } from "@/services/playback/queue/next-up-rules.service";

/**
 * The active profile's playback preferences that are not part of the shared
 * preference contract: Next Up rules and per-series/per-file subtitle timing.
 * The two registrations stay separate sub-apps so neither accumulates the
 * other's route types; the v1 router mounts both under `/me`.
 */
function mePreferencesShell(prefix: string) {
	return new Elysia({ prefix, tags: ["My Profile & Playback"] })
		.use(commonModel)
		.use(authMiddleware)
		.use(rateLimitMiddleware)
		.guard({ auth: true, profileRequired: true });
}

export const nextUpRoutes = mePreferencesShell("/me/next-up")
	.model({
		"me.next-up.rules": NextUpRulesSchema,
		"me.next-up.age.body": NextUpMaxAgeBodySchema,
		"me.next-up.age.response": NextUpMaxAgeResultSchema,
		"me.next-up.rejection.response": NextUpRejectionResultSchema,
		"me.next-up.rewatch.response": NextUpRewatchResultSchema,
	})
	.get("/rules", async ({ profile }) => await nextUpRulesService.getRules(requireProfileId(profile)), {
		response: { ...ROUTE_ERRORS.AUTH, 200: "me.next-up.rules" },
		detail: { description: "Effective Next Up rules of the active profile." },
	})
	.put("/rules", async ({ body, profile }) => await nextUpRulesService.setMaxAgeDays(body.maxAgeDays, requireProfileId(profile)), {
		rateLimit: routeLimit("next-up-rules-update", 30),
		body: "me.next-up.age.body",
		response: { ...ROUTE_ERRORS.VALIDATED, 200: "me.next-up.age.response" },
		detail: { description: "Set the days-back limit for saved progress in Next Up; null removes the limit." },
	})
	.put(
		"/rejections/:metadataId",
		async ({ params, profile }) => await nextUpRulesService.rejectSeries(params.metadataId, requireProfileId(profile)),
		{
			rateLimit: routeLimit("next-up-reject", 60),
			params: MetadataIdParams,
			response: { ...ROUTE_ERRORS.AUTH, 200: "me.next-up.rejection.response" },
			detail: { description: "Reject a whole series from Next Up without changing saved progress or manual playback." },
		},
	)
	.delete(
		"/rejections/:metadataId",
		async ({ params, profile }) => await nextUpRulesService.restoreSeries(params.metadataId, requireProfileId(profile)),
		{
			rateLimit: routeLimit("next-up-unreject", 60),
			params: MetadataIdParams,
			response: { ...ROUTE_ERRORS.AUTH, 200: "me.next-up.rejection.response" },
			detail: { description: "Restore a rejected series to Next Up." },
		},
	)
	.put(
		"/rewatch/:metadataId",
		async ({ params, profile }) => await nextUpRulesService.markRewatch(params.metadataId, requireProfileId(profile)),
		{
			rateLimit: routeLimit("next-up-rewatch", 60),
			params: MetadataIdParams,
			response: { ...ROUTE_ERRORS.AUTH, 200: "me.next-up.rewatch.response" },
			detail: { description: "Mark a completed series for rewatch so Next Up offers the episode after the last one played." },
		},
	)
	.delete(
		"/rewatch/:metadataId",
		async ({ params, profile }) => await nextUpRulesService.clearRewatch(params.metadataId, requireProfileId(profile)),
		{
			rateLimit: routeLimit("next-up-rewatch-clear", 60),
			params: MetadataIdParams,
			response: { ...ROUTE_ERRORS.AUTH, 200: "me.next-up.rewatch.response" },
			detail: { description: "Remove a series' rewatch marker." },
		},
	);

export const subtitleDelayRoutes = mePreferencesShell("/me")
	.model({
		"me.subtitle-delay.body": SubtitleDelayBodySchema,
		"me.media-subtitle-delay.response": MediaSubtitleDelayResponseSchema,
		"me.series-subtitle-delay.response": SeriesSubtitleDelayResponseSchema,
	})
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
			rateLimit: routeLimit("series-subtitle-delay-update", 120),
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
			rateLimit: routeLimit("series-subtitle-delay-clear", 60),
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
			rateLimit: routeLimit("media-file-subtitle-delay-update", 120),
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
			rateLimit: routeLimit("media-file-subtitle-delay-clear", 60),
			params: MediaFileIdParams,
			response: { ...ROUTE_ERRORS.NOT_FOUND, 200: "me.media-subtitle-delay.response" },
			detail: { description: "Remove a file's subtitle delay so it falls back to its series or to no shift." },
		},
	);
