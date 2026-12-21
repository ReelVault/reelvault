import {
	AdminCreateUserProfileSchema,
	AdminCreateUserSchema,
	AdminSetUserPasswordSchema,
	AdminUpdateUserProfileSchema,
	AdminUpdateUserSchema,
	AdminUserProfileSchema,
	AdminUserSchema,
	AdminUserSessionsPageSchema,
	AdminUsersQuerySchema,
	PageResponseSchema,
	ProfilePreferencesSchema,
	RevokeUsersSessionsResultSchema,
	RevokeUsersSessionsSchema,
	SeriesProgressTransferBodySchema,
	SeriesProgressTransferPreviewSchema,
	SeriesProgressTransferResultSchema,
	UpdateProfilePreferencesSchema,
	USER_INCLUDES,
	UserByIdResponseSchema,
} from "@reelvault/sdk/common";
import { t } from "elysia";

import { routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { adminShell } from "@/api/routes/admin/admin-shell.routes";
import { includeFieldSchema, PaginationQuerySchema, projectedResponseSchema, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { SessionIdParams, UserIdParams, UserProfileIdParams } from "@/api/schemas/common/route-params.schema";
import { revokeSessionsForAdministration } from "@/services/admin/users/admin-user-sessions.service";
import { adminUsersService } from "@/services/admin/users/admin-users.service";
import { previewSeriesProgressTransfer, transferSeriesProgress } from "@/services/admin/users/progress-transfer.service";
import { actionViewer } from "@/services/auth/permissions/admin-actions.service";
import { parseMetadataIncludes } from "@/services/catalog/metadata/records/metadata-state.reader";

const USER_INCLUDE_NAMES: ReadonlySet<string> = new Set(USER_INCLUDES);

const DryRunQuerySchema = t.Object({ dryRun: t.Optional(t.Boolean()) });

/** Dry-run preview of a delete: the rows and avatar files the cascade would remove, plus plugin refusals. */
const AdminDeleteImpactSchema = t.Object({
	dryRun: t.Literal(true),
	profiles: t.Integer({ minimum: 0 }),
	sessions: t.Integer({ minimum: 0 }),
	files: t.Integer({ minimum: 0 }),
	pluginRefusals: t.Integer({ minimum: 0 }),
});

/**
 * `GET /users/:userId` query: `include` with at most two names. The names
 * themselves are checked by the handler against `USER_INCLUDES`, so an
 * unknown one answers `validation.invalid_include` instead of a schema error.
 */
const UserByIdQuerySchema = t.Object({
	include: includeFieldSchema(USER_INCLUDES.length),
});

/** The fragments the by-id read does not already carry: profiles and the first active-sessions page, each only when asked for. */
async function userFragments(userId: string, included: ReadonlySet<string>): Promise<Record<string, unknown>> {
	const fragment: Record<string, unknown> = {};
	const [profiles, sessions] = await Promise.all([
		included.has("profiles") ? adminUsersService.getProfiles(userId) : undefined,
		included.has("sessions") ? adminUsersService.getSessions(userId, { page: 1, limit: 25 }) : undefined,
	]);

	if (profiles) fragment.profiles = profiles;
	if (sessions) fragment.sessions = sessions;

	return fragment;
}

export const adminUsersRoutes = adminShell()
	.model({
		"admin.user": AdminUserSchema,
		"admin.userProfile": AdminUserProfileSchema,
		"admin.usersPage": PageResponseSchema(projectedResponseSchema(AdminUserSchema)),
		"admin.createUser": AdminCreateUserSchema,
		"admin.createUserProfile": AdminCreateUserProfileSchema,
		"admin.updateUser": AdminUpdateUserSchema,
		"admin.setUserPassword": AdminSetUserPasswordSchema,
		"admin.userProfilePreferences": ProfilePreferencesSchema,
		"admin.userProfilePreferencesUpdate": UpdateProfilePreferencesSchema,
	})
	.get("/users", async ({ query, user }) => await adminUsersService.getAll(query, actionViewer(user)), {
		rateLimit: routeLimit("admin-users-list", 120),
		query: AdminUsersQuerySchema,
		response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN, 200: "admin.usersPage" },
		detail: {
			operationId: "listAdminUsers",
			summary: "List user accounts for administration",
			description: "List user accounts for administration.",
		},
	})
	.post("/users", async ({ body, actor, status }) => status(201, await adminUsersService.create(body, actor)), {
		rateLimit: routeLimit("admin-users-create", 10),
		body: "admin.createUser",
		response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 409: "error.response", 201: "admin.user" },
		detail: {
			operationId: "createAdminUser",
			summary: "Create a new user account as an administrator",
			description: "Create a new user account as an administrator.",
		},
	})
	.get(
		"/users/:userId",
		async ({ params, query, user }) => {
			const included = parseMetadataIncludes(query.include, USER_INCLUDE_NAMES);
			const [core, fragments] = await Promise.all([
				adminUsersService.getById(params.userId, actionViewer(user)),
				userFragments(params.userId, included),
			]);

			// This route alone answers the core row by default, restoring each
			// fragment only on request (the service keeps its shape for other callers).
			return { ...core, ...fragments };
		},
		{
			rateLimit: routeLimit("admin-users-get", 120),
			params: UserIdParams,
			query: UserByIdQuerySchema,
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 200: UserByIdResponseSchema },
			detail: {
				operationId: "getAdminUser",
				summary: "Retrieve an account for administration",
				description:
					"Retrieve an account for administration. The response is the user row by default; `include` adds its profiles (`profiles`, exactly as the profiles route returns them, never a PIN value) or its active sessions page (`sessions`, the first page exactly as the sessions route returns it). An unknown include value answers 400 `validation.invalid_include`.",
			},
		},
	)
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
		async ({ params, actor, set }) => {
			await adminUsersService.revokeSessionById(params.sessionId, actor);

			set.status = 204;

			return null;
		},
		{
			params: SessionIdParams,
			rateLimit: routeLimit("admin-user-session-revoke", 60),
			response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 409: "error.response", 204: t.Null() },
			detail: {
				operationId: "revokeAdminSession",
				summary: "End a session",
				description: "End one session. The session is signed out on its next request.",
			},
		},
	)
	.post("/sessions/bulk-revoke", async ({ body, actor }) => await revokeSessionsForAdministration(body, actor), {
		body: RevokeUsersSessionsSchema,
		rateLimit: routeLimit("admin-user-sessions-revoke", 10),
		response: { ...ROUTE_ERRORS.VALIDATED_ADMIN, 200: RevokeUsersSessionsResultSchema },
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
		response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: t.Array(AdminUserProfileSchema) },
		detail: {
			operationId: "listAdminUserProfiles",
			summary: "List profiles belonging to an account without exposing PIN values",
			description: "List profiles belonging to an account without exposing PIN values.",
		},
	})
	.post("/users/:userId/profiles", async ({ params, body, actor }) => await adminUsersService.createProfile(params.userId, body, actor), {
		rateLimit: routeLimit("admin-users-profiles-create", 30),
		params: UserIdParams,
		body: "admin.createUserProfile",
		response: { 200: "admin.userProfile", ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 409: "error.response" },
		detail: {
			operationId: "createAdminUserProfile",
			summary: "Create a profile for a user account as an administrator",
			description: "Create a profile for a user account as an administrator.",
		},
	})
	.get(
		"/users/:userId/profiles/:profileId/preferences",
		async ({ params }) => await adminUsersService.getProfilePreferences(params.userId, params.profileId),
		{
			rateLimit: routeLimit("admin-users-prefs-get", 120),
			params: UserProfileIdParams,
			response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: "admin.userProfilePreferences" },
			detail: {
				operationId: "getAdminUserProfilePreferences",
				summary: "Retrieve a user profile's preferences as an administrator",
				description: "Retrieve a user profile's preferences as an administrator.",
			},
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
			detail: {
				operationId: "updateAdminUserProfilePreferences",
				summary: "Update a user profile's preferences as an administrator",
				description: "Update a user profile's preferences as an administrator.",
			},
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
				operationId: "deleteAdminUserProfilePreferences",
				summary: "Reset a user profile's preferences to server defaults by removing all stored overrides",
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
			detail: {
				operationId: "updateAdminUserProfile",
				summary: "Update a user's profile as an administrator",
				description: "Update a user's profile as an administrator.",
			},
		},
	)
	.delete(
		"/users/:userId/profiles/:profileId",
		async ({ params, query, actor, set }) => {
			if (query.dryRun === true) return await adminUsersService.previewDeleteProfile(params.userId, params.profileId);
			await adminUsersService.deleteProfile(params.userId, params.profileId, actor);
			set.status = 204;

			return null;
		},
		{
			rateLimit: routeLimit("admin-users-profile-delete", 10),
			params: UserProfileIdParams,
			query: DryRunQuerySchema,
			response: { 400: "error.response", ...ROUTE_ERRORS.ADMIN_NOT_FOUND, 200: AdminDeleteImpactSchema, 204: t.Null() },
			detail: {
				operationId: "deleteAdminUserProfile",
				summary: "Delete a user's profile as an administrator",
				description:
					"Delete a user's profile as an administrator. With `dryRun: true` nothing is deleted and the response reports the impact counts instead.",
			},
		},
	)
	.post(
		"/users/:userId/profiles/progress-transfer",
		async ({ params, body, actor }) => {
			const { dryRun, ...transfer } = body;
			if (dryRun === true) return await previewSeriesProgressTransfer({ ...transfer, userId: params.userId });

			return await transferSeriesProgress({ ...transfer, userId: params.userId }, actor);
		},
		{
			rateLimit: routeLimit("admin-progress-transfer", 10),
			params: UserIdParams,
			body: SeriesProgressTransferBodySchema,
			response: {
				...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND,
				200: t.Union([SeriesProgressTransferPreviewSchema, SeriesProgressTransferResultSchema]),
			},
			detail: {
				operationId: "transferSeriesProgress",
				summary: "Copy or move a series' progress to another profile",
				description:
					"With `dryRun: true` nothing is written and the reply is the preview of the counts. Copy or move a series' progress and watched history to another profile of the same account. `copy` keeps the source rows; `move` deletes them in the same transaction. Collisions by watched date use newest-wins (progress by row update time). The transfer is audited with source, target and counts.",
			},
		},
	)
	.patch("/users/:userId", async ({ params, body, actor }) => await adminUsersService.update(params.userId, body, actor), {
		rateLimit: routeLimit("admin-users-update", 30),
		params: UserIdParams,
		body: "admin.updateUser",
		response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 409: "error.response", 200: "admin.user" },
		detail: {
			operationId: "updateAdminUser",
			summary: "Change a user's role, account block status or session policy",
			description: "Change a user's role, account block status or session policy.",
		},
	})
	.put(
		"/users/:userId/password",
		async ({ params, body, actor, set }) => {
			await adminUsersService.setPassword(params.userId, body, actor);
			set.status = 204;

			return null;
		},
		{
			rateLimit: routeLimit("admin-users-set-password", 10),
			params: UserIdParams,
			body: "admin.setUserPassword",
			response: { ...ROUTE_ERRORS.VALIDATED_ADMIN_NOT_FOUND, 204: t.Null() },
			detail: {
				operationId: "putAdminUserPassword",
				summary: "Set a user account's password as an administrator",
				description: "Set a user account's password as an administrator.",
			},
		},
	)
	.delete(
		"/users/:userId",
		async ({ params, query, actor, set }) => {
			if (query.dryRun === true) return await adminUsersService.previewDelete(params.userId, actor);
			await adminUsersService.delete(params.userId, actor);
			set.status = 204;

			return null;
		},
		{
			rateLimit: routeLimit("admin-users-delete", 10),
			params: UserIdParams,
			query: DryRunQuerySchema,
			response: {
				400: "error.response",
				...ROUTE_ERRORS.ADMIN_NOT_FOUND,
				409: "error.response",
				200: AdminDeleteImpactSchema,
				204: t.Null(),
			},
			detail: {
				operationId: "deleteAdminUser",
				summary: "Permanently delete an account and its cascaded profiles, sessions, and account data",
				description:
					"Permanently delete an account and its cascaded profiles, sessions, and account data. With `dryRun: true` nothing is deleted and the response reports the impact counts (profiles, active sessions, avatar files and plugin refusals) instead.",
			},
		},
	);
