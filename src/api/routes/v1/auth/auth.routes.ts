import {
	ChangePasswordRequestSchema,
	ChangePasswordResponseSchema,
	LoginRequestSchema,
	LoginResponseSchema,
	LogoutResponseSchema,
	PluginAuthBeginChallengeSchema,
	PluginAuthBeginRequestSchema,
	PluginAuthCompleteRequestSchema,
	PluginLoginBodySchema,
	PluginLoginProvidersResponseSchema,
	RegisterRequestSchema,
	RegisterResponseSchema,
	SessionResponseSchema,
} from "@reelvault/sdk/common";
import { Elysia, t } from "elysia";

import { ACCOUNT_SECURITY_WINDOW_MS } from "@/api/api.constants";
import { assertAuthRequestOrigin } from "@/api/middleware/auth/auth-origin.guard";
import { rateLimitMiddleware, routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { commonModel, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { authService } from "@/services/auth/auth.service";
import { authPluginService } from "@/services/auth/plugin-auth/plugin-auth.service";
import { getCookieDomainFromOrigin } from "@/utils/http/cookie-domain.utils";
import { isSecureRequest } from "@/utils/http/cookie-scheme.utils";
import { buildPluginAuthFlowCookieHeader } from "@/utils/http/plugin-auth-flow.utils";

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
		"auth.plugin_providers.response": PluginLoginProvidersResponseSchema,
		"auth.plugin_login.body": PluginLoginBodySchema,
		"auth.plugin_begin.body": PluginAuthBeginRequestSchema,
		"auth.plugin_begin.response": PluginAuthBeginChallengeSchema,
		"auth.plugin_complete.body": PluginAuthCompleteRequestSchema,
	})
	.post("/register", async ({ body, request }) => await authService.register(body, request), {
		body: "auth.register.body",
		response: {
			200: "auth.register.response",
			400: "error.response",
			403: "error.response",
			429: "error.response",
			500: "error.response",
		},
		rateLimit: routeLimit("auth-register", 5, ACCOUNT_SECURITY_WINDOW_MS),
		detail: {
			operationId: "registerAuth",
			summary: "Create a new user account with email and password",
			security: [],
			description: "Create a new user account with email and password.",
		},
	})
	.post("/login", async ({ body, request }) => await authService.login(body, request), {
		body: "auth.login.body",
		response: { 200: "auth.login.response", 400: "error.response", ...ROUTE_ERRORS.AUTH_LIMITED, 500: "error.response" },
		rateLimit: { ...routeLimit("auth-login", 5), perBody: "email" },
		detail: {
			operationId: "loginAuth",
			summary: "Authenticate user and receive a session token",
			security: [],
			description: "Authenticate user and receive a session token.",
		},
	})
	.get("/providers", () => authPluginService.listProviders(), {
		rateLimit: routeLimit("auth-plugin-providers", 60),
		response: { 200: "auth.plugin_providers.response", 429: "error.response", 500: "error.response" },
		detail: {
			operationId: "listAuthProviders",
			summary: "List the enabled external authentication providers",
			security: [],
			description: "Public: the enabled external authentication providers contributed by plugins.",
		},
	})
	.post(
		"/providers/:providerId/login",
		async ({ params, body, request }) => await authPluginService.login(params.providerId, body, request),
		{
			body: "auth.plugin_login.body",
			response: {
				200: LoginResponseSchema,
				...ROUTE_ERRORS.VALIDATED_NOT_FOUND,
				403: "error.response",
				500: "error.response",
			},
			// Anonymous callers carry an IP bucket; perParam splits it by provider so one
			// provider cannot consume another's budget.
			rateLimit: { ...routeLimit("auth-plugin-login", 5, ACCOUNT_SECURITY_WINDOW_MS), perParam: "providerId" },
			detail: {
				operationId: "loginAuthProvider",
				summary: "Sign in through an enabled plugin authentication provider",
				security: [],
				description: "Sign in through an enabled plugin authentication provider.",
			},
		},
	)
	.post(
		"/providers/:providerId/begin",
		async ({ params, body, request }) => {
			const challenge = await authPluginService.begin(params.providerId, body, request);

			return new Response(JSON.stringify(challenge), {
				status: 200,
				headers: {
					"content-type": "application/json",
					"set-cookie": buildPluginAuthFlowCookieHeader(params.providerId, challenge, request),
				},
			});
		},
		{
			body: "auth.plugin_begin.body",
			response: {
				200: "auth.plugin_begin.response",
				...ROUTE_ERRORS.VALIDATED_NOT_FOUND,
				403: "error.response",
				500: "error.response",
			},
			rateLimit: { ...routeLimit("auth-plugin-begin", 10, ACCOUNT_SECURITY_WINDOW_MS), perParam: "providerId" },
			detail: {
				operationId: "beginAuthProvider",
				summary: "Start a plugin redirect/device flow; returns the host-bound challenge with a single-use state",
				security: [],
				description: "Start a plugin redirect/device flow; returns the host-bound challenge with a single-use state.",
			},
		},
	)
	.get(
		"/providers/:providerId/callback",
		({ request }) => {
			const requestUrl = new URL(request.url);
			const target = new URL("/", requestUrl);
			target.search = requestUrl.search;

			return new Response(null, { status: 302, headers: { location: target.toString() } });
		},
		{
			rateLimit: routeLimit("auth-plugin-callback", 60),
			response: { 302: t.Null(), 429: "error.response" },
			detail: {
				operationId: "completeAuthProviderCallback",
				summary: "Redirect a provider callback to the client with its query parameters",
				security: [],
				description:
					"Thin redirect for the host-built plugin-auth callback URL: sends the browser to the app root with the provider's query parameters (state, code, …) intact so the client finishes the flow through the complete route.",
			},
		},
	)
	.post(
		"/providers/:providerId/complete",
		async ({ params, body, request }) => await authPluginService.complete(params.providerId, body, request),
		{
			body: "auth.plugin_complete.body",
			response: {
				200: LoginResponseSchema,
				...ROUTE_ERRORS.VALIDATED_NOT_FOUND,
				403: "error.response",
				500: "error.response",
			},
			rateLimit: { ...routeLimit("auth-plugin-complete", 5, ACCOUNT_SECURITY_WINDOW_MS), perParam: "providerId" },
			detail: {
				operationId: "completeAuthProvider",
				summary: "Finish a plugin redirect/device flow: the host maps the proved identity and issues a ReelVault session",
				security: [],
				description: "Finish a plugin redirect/device flow: the host maps the proved identity and issues a ReelVault session.",
			},
		},
	)
	.post(
		"/logout",
		async ({ request, cookie: { profile_unlock, current_profile_id } }) => {
			// A persisted unlock token must not survive logout — otherwise a later
			// login on the same browser could enter the PIN profile without the PIN.
			// Clear with the same Domain the cookies were set with, not host-only removal.
			const clearOptions = {
				value: "",
				path: "/",
				httpOnly: true,
				secure: isSecureRequest(request),
				sameSite: "lax" as const,
				maxAge: 0,
				domain: getCookieDomainFromOrigin(request.headers.get("origin"), request.headers.get("host")),
			};
			profile_unlock?.set(clearOptions);
			current_profile_id?.set(clearOptions);

			return await authService.logout(request);
		},
		{
			rateLimit: routeLimit("auth-logout", 30),
			response: {
				200: "auth.logout.response",
				403: "error.response",
				404: "error.response",
				429: "error.response",
			},
			detail: {
				operationId: "logoutAuth",
				summary: "Invalidate the current session and logout the user",
				description: "Invalidate the current session and logout the user.",
			},
		},
	);
