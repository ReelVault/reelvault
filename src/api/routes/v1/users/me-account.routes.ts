import {
	ActiveSessionsResponseSchema,
	ChangePasswordRequestSchema,
	ChangePasswordResponseSchema,
	PASSWORD_MAX_LENGTH,
	TwoFactorBackupCodesSchema,
	TwoFactorConfirmRequestSchema,
	TwoFactorDisableResponseSchema,
	TwoFactorEnrollmentSchema,
	TwoFactorSignInResponseSchema,
	TwoFactorStatusSchema,
} from "@reelvault/sdk/common";
import { Elysia, t } from "elysia";

import { ACCOUNT_SECURITY_WINDOW_MS, TWO_FACTOR_MANAGEMENT_WINDOW_MS, TWO_FACTOR_VERIFY_WINDOW_MS } from "@/api/api.constants";
import { assertAuthRequestOrigin } from "@/api/middleware/auth/auth-origin.guard";
import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { rateLimitMiddleware, routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { commonModel, PaginationSchema, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { SessionIdParams } from "@/api/schemas/common/route-params.schema";
import { requireUser } from "@/api/utils/access-context.utils";
import { authService } from "@/services/auth/auth.service";
import { sessionsService } from "@/services/auth/sessions/sessions.service";
import { twoFactorService } from "@/services/auth/two-factor/two-factor.service";

/** The signed-in account's own security settings: sessions, password and two-factor. */
export const meAccountRoutes = new Elysia({ prefix: "/me", tags: ["Account"] })
	.use(commonModel)
	.use(authMiddleware)
	.use(rateLimitMiddleware)
	.onBeforeHandle(({ request }) => assertAuthRequestOrigin(request))
	.model({
		"me.password.body": ChangePasswordRequestSchema,
		"me.password.response": ChangePasswordResponseSchema,
	})
	.guard({ auth: true })
	.get(
		"/sessions",
		async ({ request, session, user, query }) => await sessionsService.list(request.headers, session?.id, user?.id, query),
		{
			query: PaginationSchema,
			response: { 400: "error.response", ...ROUTE_ERRORS.AUTH, 403: "error.response", 200: ActiveSessionsResponseSchema },
			rateLimit: routeLimit("me-sessions-list", 60),
			detail: {
				operationId: "listMeSessions",
				summary: "List the caller's active sessions",
				description: "Requires a session. Lists the account's active sessions without exposing session tokens; the current one is marked.",
			},
		},
	)
	.post(
		"/sessions/revoke-others",
		async ({ request, session, user, set }) => {
			await sessionsService.revokeOthers(request.headers, session?.id, user?.id);
			set.status = 204;

			return null;
		},
		{
			response: { ...ROUTE_ERRORS.AUTH, 403: "error.response", 204: t.Null() },
			rateLimit: routeLimit("me-sessions-revoke-others", 30),
			detail: {
				operationId: "revokeOtherMeSessions",
				summary: "Sign out every other session",
				description: "Requires a session. Revokes every session of the account except the current one. Safe to repeat.",
			},
		},
	)
	.delete(
		"/sessions/:sessionId",
		async ({ params, request, session, user, set }) => {
			await sessionsService.revoke(params.sessionId, request.headers, session?.id, user?.id);
			set.status = 204;

			return null;
		},
		{
			params: SessionIdParams,
			response: { 400: "error.response", ...ROUTE_ERRORS.AUTH, 403: "error.response", 404: "error.response", 204: t.Null() },
			rateLimit: routeLimit("me-session-revoke", 60),
			detail: {
				operationId: "revokeMeSession",
				summary: "Sign out one session",
				description:
					"Requires a session. Revokes one of the account's sessions other than the current one; `404` when it does not belong to the caller.",
			},
		},
	)
	.put("/password", async ({ body, request, session, user }) => await authService.changePassword(body, request, user?.id, session?.id), {
		body: "me.password.body",
		response: { ...ROUTE_ERRORS.AUTH, 403: "error.response", 400: "error.response", 200: "me.password.response" },
		rateLimit: routeLimit("me-password", 5, ACCOUNT_SECURITY_WINDOW_MS),
		detail: {
			operationId: "changeMePassword",
			summary: "Change the caller's password",
			description: "Requires a session and the current password. Every other session is revoked; the current one stays signed in.",
		},
	})
	.get(
		"/two-factor",
		async ({ request, user }) => ({
			enabled: requireUser(user).twoFactorEnabled,
			backupCodesRemaining: (await twoFactorService.countRemainingBackupCodes(request.headers)).remaining,
		}),
		{
			response: { ...ROUTE_ERRORS.AUTH, 403: "error.response", 200: TwoFactorStatusSchema },
			rateLimit: routeLimit("me-two-factor", 30, TWO_FACTOR_MANAGEMENT_WINDOW_MS),
			detail: {
				operationId: "getMeTwoFactor",
				summary: "Read the caller's two-factor state",
				description:
					"Requires a session. Core: `enabled` and `backupCodesRemaining` (`null` while two-factor is off). The codes themselves are never returned.",
			},
		},
	)
	.post("/two-factor", async ({ request, body }) => await twoFactorService.enable(request.headers, body.password), {
		body: t.Object({ password: t.String({ minLength: 1, maxLength: PASSWORD_MAX_LENGTH, description: "The account password." }) }),
		response: { ...ROUTE_ERRORS.VALIDATED, 403: "error.response", 200: TwoFactorEnrollmentSchema },
		rateLimit: routeLimit("two-factor:enable", 10, TWO_FACTOR_MANAGEMENT_WINDOW_MS),
		detail: {
			operationId: "startMeTwoFactor",
			summary: "Start enabling two-factor authentication",
			description:
				"Requires a session and the account password. Returns the otpauth URI to scan and one-time backup codes; two-factor turns on once `POST /me/two-factor/confirm` accepts a code.",
		},
	})
	.post("/two-factor/confirm", async ({ request, body }) => await twoFactorService.verifyTotp(request.headers, body.code), {
		body: TwoFactorConfirmRequestSchema,
		response: { ...ROUTE_ERRORS.VALIDATED, 403: "error.response", 200: TwoFactorSignInResponseSchema },
		rateLimit: routeLimit("two-factor:confirm", 5, TWO_FACTOR_VERIFY_WINDOW_MS),
		detail: {
			operationId: "confirmMeTwoFactor",
			summary: "Finish enabling two-factor authentication",
			description:
				"Requires a session. Accepts a 6-digit authenticator code from the secret returned by `POST /me/two-factor` and turns two-factor on.",
		},
	})
	.post("/two-factor/disable", async ({ request, body }) => await twoFactorService.disable(request.headers, body.password), {
		body: t.Object({ password: t.String({ minLength: 1, maxLength: PASSWORD_MAX_LENGTH, description: "The account password." }) }),
		response: { ...ROUTE_ERRORS.VALIDATED, 403: "error.response", 200: TwoFactorDisableResponseSchema },
		rateLimit: routeLimit("two-factor:disable", 10, TWO_FACTOR_MANAGEMENT_WINDOW_MS),
		detail: {
			operationId: "disableMeTwoFactor",
			summary: "Turn off two-factor authentication",
			description: "Requires a session and the account password. Responds `{ status: true }` on success.",
		},
	})
	.post(
		"/two-factor/backup-codes",
		async ({ request, body }) => await twoFactorService.generateBackupCodes(request.headers, body.password),
		{
			body: t.Object({ password: t.String({ minLength: 1, maxLength: PASSWORD_MAX_LENGTH, description: "The account password." }) }),
			response: { ...ROUTE_ERRORS.VALIDATED, 403: "error.response", 200: TwoFactorBackupCodesSchema },
			rateLimit: routeLimit("two-factor:backup-codes", 10, TWO_FACTOR_MANAGEMENT_WINDOW_MS),
			detail: {
				operationId: "regenerateMeBackupCodes",
				summary: "Replace the backup codes",
				description: "Requires a session and the account password. Issues a fresh set; the previous codes stop working.",
			},
		},
	);
