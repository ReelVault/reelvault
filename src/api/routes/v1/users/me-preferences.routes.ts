import { NextUpMaxAgeBodySchema, NextUpMaxAgeResultSchema, NextUpRulesSchema } from "@reelvault/sdk/common";
import { Elysia } from "elysia";

import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { rateLimitMiddleware, routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { commonModel, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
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
	})
	.get("/rules", async ({ profile }) => await nextUpRulesService.getRules(requireProfileId(profile)), {
		response: { ...ROUTE_ERRORS.AUTH, 200: "me.next-up.rules" },
		detail: {
			operationId: "listMeNextUpRules",
			summary: "Read the active profile's Next Up rules",
			description: "Effective Next Up rules of the active profile.",
		},
	})
	.put("/rules", async ({ body, profile }) => await nextUpRulesService.setMaxAgeDays(body.maxAgeDays, requireProfileId(profile)), {
		rateLimit: routeLimit("next-up-rules-update", 30),
		body: "me.next-up.age.body",
		response: { ...ROUTE_ERRORS.VALIDATED, 200: "me.next-up.age.response" },
		detail: {
			operationId: "putMeNextUpRules",
			summary: "Set the days-back limit for saved progress in Next Up; null removes the limit",
			description: "Set the days-back limit for saved progress in Next Up; null removes the limit.",
		},
	});
