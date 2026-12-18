import { RegisterResponseSchema, SetupAdminRequestSchema, SetupStateSchema } from "@reelvault/sdk/common";
import { Elysia } from "elysia";
import { ACCOUNT_SECURITY_WINDOW_MS } from "@/api/api.constants";
import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { assertAuthRequestOrigin } from "@/api/middleware/auth/auth-origin.guard";
import { rateLimitMiddleware, routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { commonModel } from "@/api/schemas/common/common.schema";
import { firstRunSetupService } from "@/services/auth/bootstrap/setup/setup/first-run-setup.service";
import { serverStateService } from "@/services/server/server-state.service";
import { rewriteCookieDomain } from "@/utils/http/cookie-domain.utils";

export const setupRoutes = new Elysia({
	prefix: "/setup",
	tags: ["Setup"],
})
	.use(commonModel)
	.use(rateLimitMiddleware)
	.onBeforeHandle(({ request }) => assertAuthRequestOrigin(request))
	.model({
		"setup.admin.body": SetupAdminRequestSchema,
		"setup.state": SetupStateSchema,
		"setup.admin.response": RegisterResponseSchema,
	})
	.use(authMiddleware)
	.get("", async ({ user, profile }) => await serverStateService.getSetupState(user, profile), {
		response: {
			200: "setup.state",
		},
		detail: {
			security: [],
			operationId: "getSetup",
			summary: "Read the first-run setup state",
			description:
				"Public, needs no session. `required` says whether the first administrator still has to be created, `tokenRequired` whether `POST /setup` expects `x-setup-token`, and `next` names the screen this caller should open (`setup`, `login`, `profiles` or `app`). The LAN fields appear only while setup is required and no public URL is set.",
		},
	})
	.post(
		"/",
		async ({ body, request, server }) =>
			rewriteCookieDomain(
				await firstRunSetupService.createAdminFromRequest(body, request.headers, server?.requestIP(request)?.address),
				request.headers.get("origin"),
				request.headers.get("host"),
			),
		{
			body: "setup.admin.body",
			// The setup token is the only credential — throttle guessing.
			rateLimit: routeLimit("setup:create-admin", 10, ACCOUNT_SECURITY_WINDOW_MS),
			response: {
				200: "setup.admin.response",
				400: "error.response",
				403: "error.response",
				409: "error.response",
			},
			detail: {
				operationId: "createSetup",
				summary: "Create the first administrator",
				security: [],
				description:
					"Create the first administrator. Requires the x-setup-token header when SETUP_TOKEN_ENABLED=true; without a setup token the request must come from a loopback address.",
			},
		},
	);
