import {
	AdminCreateUserProfileSchema,
	AdminCreateUserSchema,
	AdminSetUserPasswordSchema,
	AdminUpdateUserProfileSchema,
	AdminUserProfileSchema,
	AdminUserSchema,
	AdminUserSessionsPageSchema,
	AdminUsersQuerySchema,
	PaginatedResponseSchema,
	ProfilePreferencesSchema,
	ProjectedResponseSchema,
	SeriesProgressTransferBodySchema,
	SeriesProgressTransferPreviewSchema,
	SeriesProgressTransferResultSchema,
	SuccessResponseSchema,
	UpdateProfilePreferencesSchema,
} from "@reelvault/sdk/common";
import { t } from "elysia";
import { routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { adminShell } from "@/api/routes/admin/admin-shell.routes";
import { PaginationQuerySchema, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { SessionIdParams, UserIdParams, UserProfileIdParams } from "@/api/schemas/common/route-params.schema";
import { revokeSessionsForAdministration } from "@/services/admin/users/admin-user-sessions.service";
import { adminUsersService } from "@/services/admin/users/admin-users.service";
import { previewSeriesProgressTransfer, transferSeriesProgress } from "@/services/admin/users/progress-transfer.service";
import { actionViewer } from "@/services/auth/permissions/admin-actions.service";

/** Explicit ids and/or a scope; the server resolves both and applies the safety guards. */
const RevokeSessionsWithScopeSchema = t.Object({
	userIds: t.Optional(t.Array(t.String({ minLength: 1, maxLength: 64 }), { minItems: 1, maxItems: 100 })),
	role: t.Optional(t.Union([t.Literal("admin"), t.Literal("user")])),
	banned: t.Optional(t.Boolean()),
	inactiveDays: t.Optional(t.Integer({ minimum: 1, maximum: 3650 })),
	excludeSelf: t.Optional(t.Boolean()),
	dryRun: t.Optional(t.Boolean()),
});

const RevokeSessionsPreviewResultSchema = t.Object({
	matched: t.Integer({ minimum: 0 }),
	affected: t.Integer({ minimum: 0 }),
	results: t.Array(
		t.Object({
			id: t.String(),
			status: t.Union([t.Literal("revoked"), t.Literal("would_revoke"), t.Literal("skipped")]),
			errorCode: t.Optional(t.String()),
		}),
	),
});

export const adminUsersRoutes = adminShell()
	.model({
		"admin.user": AdminUserSchema,
		"admin.userProfile": AdminUserProfileSchema,
		"admin.usersPage": PaginatedResponseSchema(ProjectedResponseSchema(AdminUserSchema)),
		"admin.createUser": AdminCreateUserSchema,
		"admin.createUserProfile": AdminCreateUserProfileSchema,
		"admin.setUserPassword": AdminSetUserPasswordSchema,
		"admin.userProfilePreferences": ProfilePreferencesSchema,
		"admin.userProfilePreferencesUpdate": UpdateProfilePreferencesSchema,
	})
	.get("/users", async ({ query, user }) => await adminUsersService.getAll(query, actionViewer(user)), {
		rateLimit: routeLimit("admin-users-list", 120),
		query: AdminUsersQuerySchema,
		response: { ...ROUTE_ERRORS.ADMIN, 200: "admin.usersPage" },
		detail: { description: "List user accounts for administration." },
	})
	.post("/users", async ({ body, actor, status }) => status(201, await adminUsersService.create(body, actor)), {
		rateLimit: routeLimit("admin-users-create", 10),
		body: "admin.createUser",
		response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 409: "error.response", 201: "admin.user" },
		detail: { description: "Create a new user account as an administrator." },
	})
	.get("/users/:userId", async ({ params, user }) => await adminUsersService.getById(params.userId, actionViewer(user)), {
		rateLimit: routeLimit("admin-users-get", 120),
		params: UserIdParams,
		response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: "admin.user" },
		detail: { description: "Retrieve an account for administration." },
	})
	.get("/users/:userId/full", async ({ params, user }) => await adminUsersService.getByIdWithProfiles(params.userId, actionViewer(user)), {
		rateLimit: routeLimit("admin-users-get-full", 120),
		params: UserIdParams,
		response: {
			...ROUTE_ERRORS.ADMIN_NOT_FOUND,
			200: t.Object({ user: AdminUserSchema, profiles: t.Array(AdminUserProfileSchema) }),
		},
		detail: { description: "Retrieve user account and profiles in one call." },
	})
	.get("/sessions", async ({ query }) => await adminUsersService.getSessions(query.userId, query), {
		query: t.Composite([
			t.Object({ userId: t.String({ description: "The account whose sessions are listed." }) }),
			PaginationQuerySchema({ maxLimit: 100, defaultLimit: 25, defaultPage: 1 }),
		]),
		rateLimit: routeLimit("admin-user-sessions", 60),
		response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: AdminUserSessionsPageSchema },
		detail: {
			operationId: "listAdminSessions",
			summary: "List a user's sessions",
			description: "List a user's sessions that have not expired: device, address and times. Tokens are never included.",
		},
	})
	.delete(
		"/sessions/:sessionId",
		async ({ params, actor }) => {
			await adminUsersService.revokeSessionById(params.sessionId, actor);

			return { success: true };
		},
		{
			params: SessionIdParams,
			rateLimit: routeLimit("admin-user-session-revoke", 60),
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: SuccessResponseSchema },
			detail: {
				operationId: "revokeAdminSession",
				summary: "End a session",
				description: "End one session. The session is signed out on its next request.",
			},
		},
	)
	.post("/sessions/bulk-revoke", async ({ body, actor }) => await revokeSessionsForAdministration(body, actor), {
		body: RevokeSessionsWithScopeSchema,
		rateLimit: routeLimit("admin-user-sessions-revoke", 10),
		response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 200: RevokeSessionsPreviewResultSchema },
		detail: {
			operationId: "bulkRevokeSessions",
			summary: "End the sessions of several users",
			description:
				"End the sessions of up to 100 users, selected explicitly or by role, block state and inactivity. The acting administrator and the last remaining admin are never revoked. With dryRun: true nothing is revoked and the response reports what would be affected; real revocations are audited.",
		},
	})
	.get("/users/:userId/profiles", async ({ params }) => await adminUsersService.getProfiles(params.userId), {
		rateLimit: routeLimit("admin-users-profiles-list", 120),
		params: UserIdParams,
		response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: t.Array(AdminUserProfileSchema) },
		detail: { description: "List profiles belonging to an account without exposing PIN values." },
	})
	.post("/users/:userId/profiles", async ({ params, body, actor }) => await adminUsersService.createProfile(params.userId, body, actor), {
		rateLimit: routeLimit("admin-users-profiles-create", 30),
		params: UserIdParams,
		body: "admin.createUserProfile",
		response: { 200: "admin.userProfile", ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 409: "error.response" },
		detail: { description: "Create a profile for a user account as an administrator." },
	})
	.get(
		"/users/:userId/profiles/:profileId/preferences",
		async ({ params }) => await adminUsersService.getProfilePreferences(params.userId, params.profileId),
		{
			rateLimit: routeLimit("admin-users-prefs-get", 120),
			params: UserProfileIdParams,
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: "admin.userProfilePreferences" },
			detail: { description: "Retrieve a user profile's preferences as an administrator." },
		},
	)
	.patch(
		"/users/:userId/profiles/:profileId/preferences",
		async ({ params, body, actor }) => await adminUsersService.updateProfilePreferences(params.userId, params.profileId, body, actor),
		{
			rateLimit: routeLimit("admin-users-prefs-update", 30),
			params: UserProfileIdParams,
			body: "admin.userProfilePreferencesUpdate",
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: "admin.userProfilePreferences" },
			detail: { description: "Update a user profile's preferences as an administrator." },
		},
	)
	.delete(
		"/users/:userId/profiles/:profileId/preferences",
		async ({ params, actor }) => await adminUsersService.resetProfilePreferences(params.userId, params.profileId, actor),
		{
			rateLimit: routeLimit("admin-users-prefs-reset", 10),
			params: UserProfileIdParams,
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: "admin.userProfilePreferences" },
			detail: {
				description: "Reset a user profile's preferences to server defaults by removing all stored overrides.",
			},
		},
	)
	.patch(
		"/users/:userId/profiles/:profileId",
		async ({ params, body, actor }) => await adminUsersService.updateProfile(params.userId, params.profileId, body, actor),
		{
			rateLimit: routeLimit("admin-users-profile-update", 30),
			params: UserProfileIdParams,
			body: AdminUpdateUserProfileSchema,
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: "admin.userProfile" },
			detail: { description: "Update a user's profile as an administrator." },
		},
	)
	.delete(
		"/users/:userId/profiles/:profileId",
		async ({ params, actor }) => await adminUsersService.deleteProfile(params.userId, params.profileId, actor),
		{
			rateLimit: routeLimit("admin-users-profile-delete", 10),
			params: UserProfileIdParams,
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: SuccessResponseSchema },
			detail: { description: "Delete a user's profile as an administrator." },
		},
	)
	.post(
		"/users/:userId/profiles/progress-transfer/preview",
		async ({ params, body }) => await previewSeriesProgressTransfer({ ...body, userId: params.userId }),
		{
			rateLimit: routeLimit("admin-progress-transfer-preview", 30),
			params: UserIdParams,
			body: SeriesProgressTransferBodySchema,
			response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: SeriesProgressTransferPreviewSchema },
			detail: {
				description:
					"Preview a series progress transfer without writing anything. Both profiles must belong to the account. Collisions are settled by newest watched date per file and UTC day (progress by row update time); equal dates keep the target. Stable codes: progress_transfer.foreign_profile, progress_transfer.foreign_series, progress_transfer.same_profile, progress_transfer.no_progress.",
			},
		},
	)
	.post(
		"/users/:userId/profiles/progress-transfer",
		async ({ params, body, actor }) => await transferSeriesProgress({ ...body, userId: params.userId }, actor),
		{
			rateLimit: routeLimit("admin-progress-transfer", 10),
			params: UserIdParams,
			body: SeriesProgressTransferBodySchema,
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: SeriesProgressTransferResultSchema },
			detail: {
				description:
					"Copy or move a series' progress and watched history to another profile of the same account. `copy` keeps the source rows; `move` deletes them in the same transaction. Collisions by watched date use newest-wins (progress by row update time). The transfer is audited with source, target and counts.",
			},
		},
	)
	.patch("/users/:userId", async ({ params, body, actor }) => await adminUsersService.update(params.userId, body, actor), {
		rateLimit: routeLimit("admin-users-update", 30),
		params: UserIdParams,
		body: t.Object({
			role: t.Optional(t.Union([t.Literal("admin"), t.Literal("user")])),
			banned: t.Optional(t.Boolean()),
			banReason: t.Optional(t.Nullable(t.String({ maxLength: 500 }))),
			sessionLifetimeSeconds: t.Optional(t.Nullable(t.Integer({ minimum: 60 }))),
			sessionIdleSeconds: t.Optional(t.Nullable(t.Integer({ minimum: 60 }))),
		}),
		response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: "admin.user" },
		detail: { description: "Change a user's role, account block status or session policy." },
	})
	.put("/users/:userId/password", async ({ params, body, actor }) => await adminUsersService.setPassword(params.userId, body, actor), {
		rateLimit: routeLimit("admin-users-set-password", 10),
		params: UserIdParams,
		body: "admin.setUserPassword",
		response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: "success.response" },
		detail: { description: "Set a user account's password as an administrator." },
	})
	.delete("/users/:userId", async ({ params, actor }) => await adminUsersService.delete(params.userId, actor), {
		rateLimit: routeLimit("admin-users-delete", 10),
		params: UserIdParams,
		response: { ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: SuccessResponseSchema },
		detail: { description: "Permanently delete an account and its cascaded profiles, sessions, and account data." },
	});
