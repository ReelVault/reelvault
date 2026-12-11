import {
	CopyProfilePreferencesSchema,
	CreateProfileSchema,
	PaginatedResponseSchema,
	ProfileFiltersSchema,
	ProfilePolicyListSchema,
	ProfilePreferenceDefaultsSchema,
	ProfilePreferencesSchema,
	ProfileSchema,
	ProfileSortingSchema,
	ProjectedResponseSchema,
	SwitchProfileSchema,
	UpdateProfilePreferencesSchema,
	UpdateProfileSchema,
} from "@reelvault/sdk/common";
import { Elysia, t } from "elysia";
import { ACCOUNT_SECURITY_WINDOW_MS } from "@/api/api.constants";
import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { rateLimitMiddleware, routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import { commonModel, listQuerySchema, ROUTE_ERRORS } from "@/api/schemas/common/common.schema";
import { IdParams } from "@/api/schemas/common/route-params.schema";
import { PROFILE_AVATAR_UPLOAD_MAX_SIZE } from "@/config/server/server.constants";
import { listProfilePolicies } from "@/services/users/profiles/profile-policy.service";
import { profilesService } from "@/services/users/profiles/profiles.service";
import { getCookieDomainFromOrigin } from "@/utils/http/cookie-domain.utils";
import { isSecureRequest } from "@/utils/http/cookie-scheme.utils";

/** Attributes shared by the profile selection cookie and the PIN unlock cookie. */
function profileCookieOptions(secure: boolean, domain: string | undefined, maxAge: number) {
	return { httpOnly: true, secure, sameSite: "lax" as const, path: "/", maxAge, domain };
}

export const profilesRoutes = new Elysia({
	prefix: "/profiles",
	tags: ["Profiles"],
})
	.use(commonModel)
	.use(authMiddleware)
	.use(rateLimitMiddleware)
	.model({
		"profile.schema": ProjectedResponseSchema(ProfileSchema),
		"profiles.paginated.schema": PaginatedResponseSchema(ProjectedResponseSchema(ProfileSchema)),
		"profile.create.body": CreateProfileSchema,
		"profile.update.body": UpdateProfileSchema,
		"profile.preferences": ProfilePreferencesSchema,
		"profile.preferences.update.body": UpdateProfilePreferencesSchema,
		"profile.preferences.defaults": ProfilePreferenceDefaultsSchema,
		"profile.switch.body": SwitchProfileSchema,
	})
	.guard({ auth: true })
	.get("/", async ({ user, query }) => await profilesService.getAll(query, user?.id), {
		query: listQuerySchema({ filters: ProfileFiltersSchema, sorting: ProfileSortingSchema }),
		response: { ...ROUTE_ERRORS.AUTH, 200: "profiles.paginated.schema" },
		detail: {
			description: "Retrieve all profiles associated with the authenticated user account.",
		},
	})
	.get("/policies", async () => await listProfilePolicies(), {
		response: { ...ROUTE_ERRORS.AUTH, 200: ProfilePolicyListSchema },
		detail: {
			description: "List the profile policies an administrator defined, for assigning one to a profile of this account.",
		},
	})
	.post(
		"/",
		async ({ body, query, user, profile, status }) =>
			status(201, await profilesService.create(body, query, user?.id, { activeProfileId: profile?.id })),
		{
			rateLimit: routeLimit("profile-create", 10),
			body: "profile.create.body",
			query: "fields.schema",
			response: { ...ROUTE_ERRORS.VALIDATED, 201: "profile.schema" },
			detail: {
				description: "Create a new profile for the authenticated account.",
			},
		},
	)
	.get("/:id", async ({ params, query, user }) => await profilesService.getById(params.id, query, user?.id), {
		params: IdParams,
		query: "fields.schema",
		response: { ...ROUTE_ERRORS.NOT_FOUND, 200: "profile.schema" },
		detail: {
			description: "Retrieve detailed information about a specific profile by its ID.",
		},
	})
	.patch(
		"/:id",
		async ({ params, body, query, user, profile }) =>
			await profilesService.update(params.id, body, query, user?.id, { activeProfileId: profile?.id }),
		{
			rateLimit: routeLimit("profile-update", 30),
			params: IdParams,
			body: "profile.update.body",
			query: "fields.schema",
			response: { ...ROUTE_ERRORS.VALIDATED_NOT_FOUND, 200: "profile.schema" },
			detail: {
				description: "Modify an existing profile. A restricted active profile may change only its own name and avatar.",
			},
		},
	)
	.delete(
		"/:id",
		async ({ params, user, profile, cookie: { current_profile_id, profile_unlock } }) => {
			const result = await profilesService.delete(params.id, user?.id, { activeProfileId: profile?.id });
			// Deleting the profile this client is acting as must not leave its id (and PIN unlock proof)
			// in cookies — every later request would otherwise resolve a profile that no longer exists.
			if (profile?.id === params.id) {
				current_profile_id?.remove();
				profile_unlock?.remove();
			}

			return result;
		},
		{
			rateLimit: routeLimit("profile-delete", 10, ACCOUNT_SECURITY_WINDOW_MS),
			params: IdParams,
			response: { ...ROUTE_ERRORS.NOT_FOUND, 200: "success.response" },
			detail: {
				description: "Permanently remove a profile from the account.",
			},
		},
	)
	.post(
		"/switch",
		async ({ body, cookie: { current_profile_id, profile_unlock }, request, user, session }) => {
			const results = await profilesService.switch(body, user?.id, {
				sessionId: session?.id,
				activeProfileId:
					typeof current_profile_id?.value === "string" ? current_profile_id.value : (request.headers.get("x-profile-id") ?? undefined),
				unlockToken: typeof profile_unlock?.value === "string" ? profile_unlock.value : undefined,
			});
			const cookieDomain = getCookieDomainFromOrigin(request.headers.get("origin"));
			const secure = isSecureRequest(request);
			current_profile_id?.set({ value: body.profileId, ...profileCookieOptions(secure, cookieDomain, 7 * 86400) });
			if (results.unlockToken) {
				profile_unlock?.set({ value: results.unlockToken, ...profileCookieOptions(secure, cookieDomain, 12 * 60 * 60) });
			} else {
				profile_unlock?.remove();
			}

			const isNativeShell = request.headers.get("x-client-shell") === "native";

			return {
				success: results.success,
				// Browser clients unlock via the Set-Cookie pair only; native shells
				// cannot read Set-Cookie reliably and replay the token as a Cookie
				// header instead — same escape hatch as quick-connect redeem.
				...(results.unlockToken && isNativeShell ? { unlockToken: results.unlockToken } : {}),
			};
		},
		{
			// PIN verification runs argon2id — cap attempts per account (middleware
			// identity is userId when no profile is active) to slow brute force.
			rateLimit: routeLimit("profile-switch", 10, ACCOUNT_SECURITY_WINDOW_MS),
			body: "profile.switch.body",
			response: {
				...ROUTE_ERRORS.VALIDATED,
				200: t.Object({ success: t.Boolean(), unlockToken: t.Optional(t.String()) }),
			},
			detail: {
				description: "Switch the active profile for the current session. Updates the session cookie.",
			},
		},
	)
	.post(
		"/:id/avatar",
		async ({ params, body, user, profile }) =>
			await profilesService.uploadAvatar(params.id, body.file, user?.id, { activeProfileId: profile?.id }),
		{
			rateLimit: routeLimit("profile-avatar-upload", 10),
			params: IdParams,
			body: t.Object({ file: t.File({ type: "image/*", maxSize: PROFILE_AVATAR_UPLOAD_MAX_SIZE }) }),
			response: {
				...ROUTE_ERRORS.VALIDATED_NOT_FOUND,
				200: t.Object({ avatarUrl: t.String() }),
			},
			detail: {
				description: "Upload, optimize and set a custom avatar image for the profile.",
			},
		},
	)
	.get("/preferences/defaults", () => profilesService.getPreferenceDefaults(), {
		response: { ...ROUTE_ERRORS.AUTH, 200: "profile.preferences.defaults" },
		detail: { description: "Server defaults a profile falls back to when it has no stored preference overrides." },
	})
	.get("/:id/pin", async ({ params, user }) => await profilesService.hasPin(params.id, user?.id), {
		params: IdParams,
		response: { ...ROUTE_ERRORS.NOT_FOUND, 200: t.Object({ hasPin: t.Boolean() }) },
		detail: { description: "Whether the authenticated user's profile has a PIN set. The PIN itself is never returned." },
	})
	.get("/:id/preferences", async ({ params, user }) => await profilesService.getPreferences(params.id, user?.id), {
		params: IdParams,
		response: { ...ROUTE_ERRORS.NOT_FOUND, 200: "profile.preferences" },
		detail: { description: "Retrieve preferences for an authenticated user's profile." },
	})
	.patch(
		"/:id/preferences",
		async ({ params, body, user, profile }) =>
			await profilesService.updatePreferences(params.id, body, user?.id, { activeProfileId: profile?.id }),
		{
			rateLimit: routeLimit("profile-preferences-update", 30),
			params: IdParams,
			body: "profile.preferences.update.body",
			response: { ...ROUTE_ERRORS.VALIDATED_NOT_FOUND, 200: "profile.preferences" },
			detail: { description: "Update preferences for an authenticated user's profile. Accepts a partial delta." },
		},
	)
	.post(
		"/:id/preferences/copy",
		async ({ params, body, user, profile }) =>
			await profilesService.copyPreferences(params.id, body.sourceProfileId, user?.id, { activeProfileId: profile?.id }),
		{
			rateLimit: routeLimit("profile-preferences-copy", 10),
			body: CopyProfilePreferencesSchema,
			response: { ...ROUTE_ERRORS.VALIDATED_NOT_FOUND, 200: "profile.preferences" },
			detail: {
				description: "Replace this profile's preference overrides with a copy of another profile's, both owned by the same account.",
			},
		},
	)
	.delete(
		"/:id/preferences",
		async ({ params, user, profile }) => await profilesService.resetPreferences(params.id, user?.id, { activeProfileId: profile?.id }),
		{
			rateLimit: routeLimit("profile-preferences-reset", 10),
			params: IdParams,
			response: { ...ROUTE_ERRORS.NOT_FOUND, 200: "profile.preferences" },
			detail: { description: "Reset preferences to server defaults by removing all stored overrides." },
		},
	);
