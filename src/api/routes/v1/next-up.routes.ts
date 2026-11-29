import { Elysia } from "elysia";
import { authMiddleware } from "@/api/middleware/auth.middleware";
import { rateLimitMiddleware } from "@/api/middleware/rate-limit.middleware";
import { commonModel, ROUTE_ERRORS } from "@/api/schemas/common.schema";
import {
	NextUpMaxAgeBodySchema,
	NextUpMaxAgeResultSchema,
	NextUpRejectionResultSchema,
	NextUpRewatchResultSchema,
	NextUpRulesSchema,
} from "@/api/schemas/next-up-rules.schema";
import { MetadataIdParams } from "@/api/schemas/route-params.schema";
import { requireProfileId } from "@/api/utils/access-context.utils";
import { nextUpRulesService } from "@/services/playback/next-up-rules.service";

/** Profile-scoped Next Up rules and their reject/restore, age-limit and rewatch actions. */
export const nextUpRoutes = new Elysia({ prefix: "/me/next-up", tags: ["My Profile & Playback"] })
	.use(commonModel)
	.use(authMiddleware)
	.use(rateLimitMiddleware)
	.model({
		"me.next-up.rules": NextUpRulesSchema,
		"me.next-up.age.body": NextUpMaxAgeBodySchema,
		"me.next-up.age.response": NextUpMaxAgeResultSchema,
		"me.next-up.rejection.response": NextUpRejectionResultSchema,
		"me.next-up.rewatch.response": NextUpRewatchResultSchema,
	})
	.guard({ auth: true, profileRequired: true })
	.get("/rules", async ({ profile }) => await nextUpRulesService.getRules(requireProfileId(profile)), {
		response: { ...ROUTE_ERRORS.AUTH, 200: "me.next-up.rules" },
		detail: { description: "Effective Next Up rules of the active profile." },
	})
	.put("/rules", async ({ body, profile }) => await nextUpRulesService.setMaxAgeDays(body.maxAgeDays, requireProfileId(profile)), {
		body: "me.next-up.age.body",
		response: { ...ROUTE_ERRORS.VALIDATED, 200: "me.next-up.age.response" },
		detail: { description: "Set the days-back limit for saved progress in Next Up; null removes the limit." },
	})
	.put(
		"/rejections/:metadataId",
		async ({ params, profile }) => await nextUpRulesService.rejectSeries(params.metadataId, requireProfileId(profile)),
		{
			params: MetadataIdParams,
			response: { ...ROUTE_ERRORS.AUTH, 200: "me.next-up.rejection.response" },
			detail: { description: "Reject a whole series from Next Up without changing saved progress or manual playback." },
		},
	)
	.delete(
		"/rejections/:metadataId",
		async ({ params, profile }) => await nextUpRulesService.restoreSeries(params.metadataId, requireProfileId(profile)),
		{
			params: MetadataIdParams,
			response: { ...ROUTE_ERRORS.AUTH, 200: "me.next-up.rejection.response" },
			detail: { description: "Restore a rejected series to Next Up." },
		},
	)
	.put(
		"/rewatch/:metadataId",
		async ({ params, profile }) => await nextUpRulesService.markRewatch(params.metadataId, requireProfileId(profile)),
		{
			params: MetadataIdParams,
			response: { ...ROUTE_ERRORS.AUTH, 200: "me.next-up.rewatch.response" },
			detail: { description: "Mark a completed series for rewatch so Next Up offers the episode after the last one played." },
		},
	)
	.delete(
		"/rewatch/:metadataId",
		async ({ params, profile }) => await nextUpRulesService.clearRewatch(params.metadataId, requireProfileId(profile)),
		{
			params: MetadataIdParams,
			response: { ...ROUTE_ERRORS.AUTH, 200: "me.next-up.rewatch.response" },
			detail: { description: "Remove a series' rewatch marker." },
		},
	);
