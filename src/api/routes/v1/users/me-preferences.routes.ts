import { Elysia } from "elysia";
import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { rateLimitMiddleware, routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { commonModel, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { MetadataIdParams } from "@/api/schemas/common/route-params.schema";
import {
	NextUpMaxAgeBodySchema,
	NextUpMaxAgeResultSchema,
	NextUpRejectionResultSchema,
	NextUpRewatchResultSchema,
	NextUpRulesSchema,
} from "@/api/schemas/playback/next-up-rules.schema";
import { requireProfileId } from "@/api/utils/access-context.utils";
import { nextUpRulesService } from "@/services/playback/queue/next-up-rules.service";

/**
 * The active profile's playback preferences that are not part of the shared
 * preference contract: Next Up rules and per-series/per-file subtitle timing.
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
