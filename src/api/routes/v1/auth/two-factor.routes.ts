import { TwoFactorSignInResponseSchema, TwoFactorVerifyRequestSchema } from "@reelvault/sdk/common";
import { Elysia } from "elysia";

import { TWO_FACTOR_VERIFY_WINDOW_MS } from "@/api/api.constants";
import { assertAuthRequestOrigin } from "@/api/middleware/auth/auth-origin.guard";
import { rateLimitMiddleware, routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { commonModel, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { twoFactorService } from "@/services/auth/two-factor/two-factor.service";

export const twoFactorRoutes = new Elysia({
	prefix: "/auth/two-factor",
	tags: ["TwoFactor"],
})
	.use(commonModel)
	.use(rateLimitMiddleware)
	.onBeforeHandle(({ request }) => assertAuthRequestOrigin(request))
	.post(
		"/verify",
		async ({ request, body }) => {
			if (body.method === "totp") return await twoFactorService.verifyTotp(request.headers, body.code);

			return await twoFactorService.verifyBackupCode(request.headers, body.code);
		},
		{
			body: TwoFactorVerifyRequestSchema,
			response: { ...ROUTE_ERRORS.VALIDATED_LIMITED, 403: "error.response", 200: TwoFactorSignInResponseSchema },
			// TOTP is a 6-digit secret and backup codes are one-time: throttle guessing hard.
			rateLimit: routeLimit("two-factor:verify", 5, TWO_FACTOR_VERIFY_WINDOW_MS),
			detail: {
				security: [],
				operationId: "verifyTwoFactor",
				summary: "Complete a two-factor sign-in",
				description:
					"Completes a sign-in that answered with a two-factor challenge. `method` is `totp` (a 6-digit authenticator code) or `backupCode` (a one-time code; a used code stops working). The response carries the new session token and user, and the session cookie is set.",
			},
		},
	);
