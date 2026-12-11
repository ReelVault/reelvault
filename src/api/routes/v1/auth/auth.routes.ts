import {
	ActiveSessionsResponseSchema,
	ChangePasswordRequestSchema,
	ChangePasswordResponseSchema,
	LoginRequestSchema,
	LoginResponseSchema,
	LogoutResponseSchema,
	RegisterRequestSchema,
	RegisterResponseSchema,
	SessionResponseSchema,
} from "@reelvault/sdk/common";
import { Elysia } from "elysia";
import { ACCOUNT_SECURITY_WINDOW_MS } from "@/api/api.constants";
import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { assertAuthRequestOrigin } from "@/api/middleware/auth/auth-origin.guard";
import { rateLimitMiddleware, routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { commonModel, PaginationSchema, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { SessionIdParams } from "@/api/schemas/common/route-params.schema";
import {
	PluginAuthBeginBodySchema,
	PluginAuthBeginResponseSchema,
	PluginAuthCompleteBodySchema,
	PluginAuthProvidersResponseSchema,
	PluginLoginBodySchema,
} from "@/api/schemas/plugins/plugin-auth.schema";
import { authService } from "@/services/auth/auth.service";
import { authPluginService } from "@/services/auth/plugin-auth/plugin-auth.service";
import { sessionsService } from "@/services/auth/sessions/sessions.service";
import { quickConnectRoutes } from "./quick-connect.routes";

export const authRoutes = new Elysia({
	prefix: "/auth",
	tags: ["Auth"],
})
	.use(commonModel)
	.use(rateLimitMiddleware)
	// Declared before the child plugin: hooks apply only to routes registered
	// after them, and quick-connect endpoints are state-changing auth requests.
	.onBeforeHandle(({ request }) => assertAuthRequestOrigin(request))
	.use(quickConnectRoutes)
	.model({
		"auth.register.body": RegisterRequestSchema,
		"auth.register.response": RegisterResponseSchema,
		"auth.login.body": LoginRequestSchema,
		"auth.login.response": LoginResponseSchema,
		"auth.change_password.body": ChangePasswordRequestSchema,
		"auth.change_password.response": ChangePasswordResponseSchema,
		"auth.logout.response": LogoutResponseSchema,
		"auth.session.response": SessionResponseSchema,
		"auth.plugin_providers.response": PluginAuthProvidersResponseSchema,
		"auth.plugin_login.body": PluginLoginBodySchema,
		"auth.plugin_begin.body": PluginAuthBeginBodySchema,
		"auth.plugin_begin.response": PluginAuthBeginResponseSchema,
		"auth.plugin_complete.body": PluginAuthCompleteBodySchema,
	})
	.post("/register", async ({ body, request }) => await authService.register(body, request), {
		body: "auth.register.body",
		response: {
			200: "auth.register.response",
			400: "error.response",
			500: "error.response",
		},
		rateLimit: routeLimit("auth-register", 5, ACCOUNT_SECURITY_WINDOW_MS),
		detail: {
			description: "Create a new user account with email and password.",
		},
	})
	.post("/login", async ({ body, request }) => await authService.login(body, request), {
		body: "auth.login.body",
		response: { 200: "auth.login.response", ...ROUTE_ERRORS.AUTH, 500: "error.response" },
		rateLimit: routeLimit("auth-login", 5),
		detail: {
			description: "Authenticate user and receive a session token.",
		},
	})
	.get("/plugin-providers", () => authPluginService.listProviders(), {
		rateLimit: routeLimit("auth-plugin-providers", 60),
		response: { 200: "auth.plugin_providers.response", 500: "error.response" },
		detail: {
			description: "Public: the enabled external authentication providers contributed by plugins.",
		},
	})
	.post("/plugin/:providerId/login", async ({ params, body, request }) => await authPluginService.login(params.providerId, body, request), {
		body: "auth.plugin_login.body",
		response: {
			200: LoginResponseSchema,
			...ROUTE_ERRORS.VALIDATED_NOT_FOUND,
			403: "error.response",
			429: "error.response",
			500: "error.response",
		},
		// Anonymous callers carry an IP bucket; perParam splits it by provider so one
		// provider cannot consume another's budget.
		rateLimit: { ...routeLimit("auth-plugin-login", 5, ACCOUNT_SECURITY_WINDOW_MS), perParam: "providerId" },
		detail: {
			description: "Sign in through an enabled plugin authentication provider.",
		},
	})
	.post(
		"/plugin/:providerId/begin",
		async ({ params, body, request }) => {
			const challenge = await authPluginService.begin(params.providerId, body, request);

			return new Response(JSON.stringify(challenge), { status: 200, headers: { "content-type": "application/json" } });
		},
		{
			body: "auth.plugin_begin.body",
			response: {
				200: "auth.plugin_begin.response",
				...ROUTE_ERRORS.VALIDATED_NOT_FOUND,
				429: "error.response",
				500: "error.response",
			},
			rateLimit: { ...routeLimit("auth-plugin-begin", 10, ACCOUNT_SECURITY_WINDOW_MS), perParam: "providerId" },
			detail: {
				description: "Start a plugin redirect/device flow; returns the host-bound challenge with a single-use state.",
			},
		},
	)
	.post(
		"/plugin/:providerId/complete",
		async ({ params, body, request }) => await authPluginService.complete(params.providerId, body, request),
		{
			body: "auth.plugin_complete.body",
			response: {
				200: LoginResponseSchema,
				...ROUTE_ERRORS.VALIDATED_NOT_FOUND,
				403: "error.response",
				429: "error.response",
				500: "error.response",
			},
			rateLimit: { ...routeLimit("auth-plugin-complete", 5, ACCOUNT_SECURITY_WINDOW_MS), perParam: "providerId" },
			detail: {
				description: "Finish a plugin redirect/device flow: the host maps the proved identity and issues a ReelVault session.",
			},
		},
	)
	.post(
		"/logout",
		async ({ request, cookie: { profile_unlock, current_profile_id } }) => {
			// A persisted unlock token must not survive logout — otherwise a later
			// login on the same browser could enter the PIN profile without the PIN.
			profile_unlock?.remove();
			current_profile_id?.remove();

			return await authService.logout(request);
		},
		{
			rateLimit: routeLimit("auth-logout", 30),
			response: {
				200: "auth.logout.response",
				404: "error.response",
			},
			detail: {
				description: "Invalidate the current session and logout the user.",
			},
		},
	)
	.use(authMiddleware)
	.get(
		"/sessions",
		async ({ request, session, user, query }) => await sessionsService.list(request.headers, session?.id, user?.id, query),
		{
			query: PaginationSchema,
			response: { ...ROUTE_ERRORS.AUTH, 200: ActiveSessionsResponseSchema },
			rateLimit: routeLimit("auth-sessions-list", 60),
			detail: { description: "List the authenticated user's active sessions without exposing session tokens." },
		},
	)
	.post(
		"/change-password",
		async ({ body, request, session, user }) => await authService.changePassword(body, request, user?.id, session?.id),
		{
			body: "auth.change_password.body",
			response: { ...ROUTE_ERRORS.AUTH, 200: "auth.change_password.response", 400: "error.response" },
			rateLimit: routeLimit("auth-change-password", 5, ACCOUNT_SECURITY_WINDOW_MS),
			detail: { description: "Change the signed-in user's password. Every other session is revoked; the current one stays signed in." },
		},
	)
	.delete("/sessions", async ({ request, session, user }) => await sessionsService.revokeOthers(request.headers, session?.id, user?.id), {
		response: { ...ROUTE_ERRORS.AUTH, 200: "success.response" },
		rateLimit: routeLimit("auth-sessions-revoke-others", 30),
		detail: { description: "Revoke every session except the current one." },
	})
	.delete(
		"/sessions/:sessionId",
		async ({ params, request, session, user }) => await sessionsService.revoke(params.sessionId, request.headers, session?.id, user?.id),
		{
			params: SessionIdParams,
			response: { ...ROUTE_ERRORS.AUTH, 403: "error.response", 404: "error.response", 200: "success.response" },
			rateLimit: routeLimit("auth-session-revoke", 60),
			detail: { description: "Revoke one of the authenticated user's non-current sessions." },
		},
	);
