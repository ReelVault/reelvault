import {
	CopyProfilePreferencesSchema,
	CreateProfileSchema,
	PageResponseSchema,
	PROFILE_INCLUDES,
	ProfileAvatarResponseSchema,
	ProfileByIdResponseSchema,
	ProfileFiltersSchema,
	ProfilePreferenceDefaultsSchema,
	ProfilePreferencesSchema,
	ProfileSchema,
	ProfileSortingSchema,
	SwitchProfileResponseSchema,
	SwitchProfileSchema,
	UpdateProfilePreferencesSchema,
	UpdateProfileSchema,
} from "@reelvault/sdk/common";
import { Elysia, t } from "elysia";

import { ACCOUNT_SECURITY_WINDOW_MS } from "@/api/api.constants";
import { authMiddleware } from "@/api/middleware/auth/auth.middleware";
import { rateLimitMiddleware, routeLimit } from "@/api/middleware/http/rate-limit.middleware";
import {
	commonModel,
	FieldsSchema,
	includeFieldSchema,
	listQuerySchema,
	projectedResponseSchema,
	ROUTE_ERRORS,
} from "@/api/schemas/common/common.schema";
import { IdParams } from "@/api/schemas/common/route-params.schema";
import { PROFILE_AVATAR_UPLOAD_MAX_SIZE } from "@/config/server/server.constants";
import { parseMetadataIncludes } from "@/services/catalog/metadata/records/metadata-state.reader";
import { profilesService } from "@/services/users/profiles/profiles.service";
import { getCookieDomainFromOrigin } from "@/utils/http/cookie-domain.utils";
import { isSecureRequest } from "@/utils/http/cookie-scheme.utils";
import { PROFILE_UNLOCK_TTL_SECONDS } from "@/utils/profiles/profile-unlock.utils";

/** Attributes shared by the profile selection cookie and the PIN unlock cookie. */
function profileCookieOptions(secure: boolean, domain: string | undefined, maxAge: number) {
	return { httpOnly: true, secure, sameSite: "lax" as const, path: "/", maxAge, domain };
}

const PROFILE_INCLUDE_NAMES: ReadonlySet<string> = new Set(PROFILE_INCLUDES);

/**
 * `GET /:id` query: `fields` plus `include` with at most one name. The name
 * itself is checked by the handler against `PROFILE_INCLUDES`, so an unknown
 * one answers `validation.invalid_include` instead of a schema error.
 */
const ProfileByIdQuerySchema = t.Composite([
	FieldsSchema,
	t.Object({
		include: includeFieldSchema(PROFILE_INCLUDES.length),
	}),
]);

export const profilesRoutes = new Elysia({
	prefix: "/me/profiles",
	tags: ["Profiles"],
})
	.use(commonModel)
	.use(authMiddleware)
	.use(rateLimitMiddleware)
	.model({
		"profile.schema": projectedResponseSchema(ProfileSchema),
		"profile.by-id.schema": projectedResponseSchema(ProfileByIdResponseSchema),
		"profiles.paginated.schema": PageResponseSchema(projectedResponseSchema(ProfileSchema)),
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
		response: { 400: "error.response", ...ROUTE_ERRORS.AUTH, 200: "profiles.paginated.schema" },
		detail: {
			operationId: "listMeProfiles",
			summary: "Retrieve all profiles associated with the authenticated user account",
			description: "Retrieve all profiles associated with the authenticated user account.",
		},
	})
	.post(
		"/",
		async ({ body, query, user, profile, profileLocked, set }) => {
			set.status = 201;

			return await profilesService.create(body, query, user?.id, { activeProfileId: profile?.id, profileLocked });
		},
		{
			rateLimit: routeLimit("profile-create", 10),
			body: "profile.create.body",
			query: "fields.schema",
			response: { ...ROUTE_ERRORS.VALIDATED, 201: "profile.schema" },
			detail: {
				operationId: "createMeProfile",
				summary: "Create a new profile for the authenticated account",
				description: "Create a new profile for the authenticated account.",
			},
		},
	)
	.get(
		"/:id",
		async ({ params, query, user }) => {
			const included = parseMetadataIncludes(query.include, PROFILE_INCLUDE_NAMES);

			// This route alone answers the core row by default, restoring the
			// preferences fragment only on request (the service keeps its shape
			// for other callers).
			if (included.has("preferences")) return await profilesService.getByIdWithPreferences(params.id, query, user?.id);

			return await profilesService.getById(params.id, query, user?.id);
		},
		{
			params: IdParams,
			query: ProfileByIdQuerySchema,
			response: { ...ROUTE_ERRORS.VALIDATED_NOT_FOUND, 200: "profile.by-id.schema" },
			detail: {
				operationId: "getMeProfile",
				summary: "Retrieve detailed information about a specific profile by its ID",
				description:
					"Retrieve detailed information about a specific profile by its ID. The response is the profile row by default; `fields` projects the row, and `include` adds its preferences (`preferences`, exactly as the preferences route returns them). An unknown include value answers 400 `validation.invalid_include`.",
			},
		},
	)
	.patch(
		"/:id",
		async ({ params, body, query, user, profile, profileLocked }) =>
			await profilesService.update(params.id, body, query, user?.id, { activeProfileId: profile?.id, profileLocked }),
		{
			rateLimit: routeLimit("profile-update", 30),
			params: IdParams,
			body: "profile.update.body",
			query: "fields.schema",
			response: { ...ROUTE_ERRORS.VALIDATED_NOT_FOUND, 200: "profile.schema" },
			detail: {
				operationId: "updateMeProfile",
				summary: "Modify an existing profile",
				description: "Modify an existing profile. A restricted active profile may change only its own name and avatar.",
			},
		},
	)
	.delete(
		"/:id",
		async ({ params, request, user, profile, profileLocked, set, cookie: { current_profile_id, profile_unlock } }) => {
			await profilesService.delete(params.id, user?.id, { activeProfileId: profile?.id, profileLocked });
			// Deleting the profile this client is acting as must not leave its id (and PIN unlock proof)
			// in cookies — every later request would otherwise resolve a profile that no longer exists.
			if (profile?.id === params.id) {
				const cookieDomain = getCookieDomainFromOrigin(request.headers.get("origin"), request.headers.get("host"));
				const clearOptions = profileCookieOptions(isSecureRequest(request), cookieDomain, 0);
				current_profile_id?.set({ value: "", ...clearOptions });
				profile_unlock?.set({ value: "", ...clearOptions });
			}

			set.status = 204;

			return null;
		},
		{
			rateLimit: routeLimit("profile-delete", 10, ACCOUNT_SECURITY_WINDOW_MS),
			params: IdParams,
			response: { 400: "error.response", ...ROUTE_ERRORS.NOT_FOUND, 204: t.Null() },
			detail: {
				operationId: "deleteMeProfile",
				summary: "Permanently remove a profile from the account",
				description: "Permanently remove a profile from the account.",
			},
		},
	)
	.put(
		"/:id/avatar",
		async ({ params, body, user, profile, profileLocked }) =>
			await profilesService.uploadAvatar(params.id, body.file, user?.id, { activeProfileId: profile?.id, profileLocked }),
		{
			rateLimit: routeLimit("profile-avatar-upload", 10),
			params: IdParams,
			body: t.Object({ file: t.File({ type: "image/*", maxSize: PROFILE_AVATAR_UPLOAD_MAX_SIZE }) }),
			response: {
				...ROUTE_ERRORS.VALIDATED_NOT_FOUND,
				200: ProfileAvatarResponseSchema,
			},
			detail: {
				operationId: "putMeProfileAvatar",
				summary: "Upload, optimize and set a custom avatar image for the profile",
				description: "Upload, optimize and set a custom avatar image for the profile.",
			},
		},
	)
	.get("/:id/preferences", async ({ params, user }) => await profilesService.getPreferences(params.id, user?.id), {
		params: IdParams,
		response: { 400: "error.response", ...ROUTE_ERRORS.NOT_FOUND, 200: "profile.preferences" },
		detail: {
			operationId: "getMeProfilePreferences",
			summary: "Retrieve preferences for an authenticated user's profile",
			description: "Retrieve preferences for an authenticated user's profile.",
		},
	})
	.patch(
		"/:id/preferences",
		async ({ params, body, user, profile, profileLocked }) =>
			await profilesService.updatePreferences(params.id, body, user?.id, { activeProfileId: profile?.id, profileLocked }),
		{
			rateLimit: routeLimit("profile-preferences-update", 30),
			params: IdParams,
			body: "profile.preferences.update.body",
			response: { ...ROUTE_ERRORS.VALIDATED_NOT_FOUND, 200: "profile.preferences" },
			detail: {
				operationId: "updateMeProfilePreferences",
				summary: "Update preferences for an authenticated user's profile",
				description: "Update preferences for an authenticated user's profile. Accepts a partial delta.",
			},
		},
	)
	.post(
		"/:id/preferences/copy",
		async ({ params, body, user, profile, profileLocked }) =>
			await profilesService.copyPreferences(params.id, body.sourceProfileId, user?.id, { activeProfileId: profile?.id, profileLocked }),
		{
			rateLimit: routeLimit("profile-preferences-copy", 10),
			body: CopyProfilePreferencesSchema,
			response: { ...ROUTE_ERRORS.VALIDATED_NOT_FOUND, 200: "profile.preferences" },
			detail: {
				operationId: "copyMeProfilePreferences",
				summary: "Copy another profile's preferences",
				description: "Replace this profile's preference overrides with a copy of another profile's, both owned by the same account.",
			},
		},
	)
	.delete(
		"/:id/preferences",
		async ({ params, user, profile, profileLocked }) =>
			await profilesService.resetPreferences(params.id, user?.id, { activeProfileId: profile?.id, profileLocked }),
		{
			rateLimit: routeLimit("profile-preferences-reset", 10),
			params: IdParams,
			response: { 400: "error.response", ...ROUTE_ERRORS.NOT_FOUND, 200: "profile.preferences" },
			detail: {
				operationId: "deleteMeProfilePreferences",
				summary: "Reset preferences to server defaults by removing all stored overrides",
				description: "Reset preferences to server defaults by removing all stored overrides.",
			},
		},
	);

/** The session's own state: which profile is active. */
export const meSessionRoutes = new Elysia({ prefix: "/me/sessions", tags: ["Profiles"] })
	.use(commonModel)
	.use(authMiddleware)
	.use(rateLimitMiddleware)
	.model({ "profile.switch.body": SwitchProfileSchema })
	.guard({ auth: true })
	.patch(
		"/current",
		async ({ body, cookie: { current_profile_id, profile_unlock }, request, user, session }) => {
			const results = await profilesService.switch(body, user?.id, {
				sessionId: session?.id,
				activeProfileId:
					typeof current_profile_id?.value === "string" ? current_profile_id.value : (request.headers.get("x-profile-id") ?? undefined),
				unlockToken: typeof profile_unlock?.value === "string" ? profile_unlock.value : undefined,
			});
			const cookieDomain = getCookieDomainFromOrigin(request.headers.get("origin"), request.headers.get("host"));
			const secure = isSecureRequest(request);
			current_profile_id?.set({ value: body.profileId, ...profileCookieOptions(secure, cookieDomain, 7 * 86400) });
			if (results.unlockToken) {
				profile_unlock?.set({ value: results.unlockToken, ...profileCookieOptions(secure, cookieDomain, PROFILE_UNLOCK_TTL_SECONDS) });
			} else {
				profile_unlock?.set({ value: "", ...profileCookieOptions(secure, cookieDomain, 0) });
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
				200: SwitchProfileResponseSchema,
			},
			detail: {
				operationId: "switchMeProfile",
				summary: "Switch the active profile of this session",
				description:
					"Requires a session. Sets the active profile (`profileId`, plus `pin` when the profile has one) and updates the session cookies. Native shells receive `unlockToken` and replay it as a cookie.",
			},
		},
	);

/** Reference data every signed-in caller reads: the policies a profile can be assigned and the preference defaults. */
export const profileReferenceRoutes = new Elysia({ tags: ["Profiles"] })
	.use(commonModel)
	.use(authMiddleware)
	.use(rateLimitMiddleware)
	.model({ "profile.preferences.defaults": ProfilePreferenceDefaultsSchema })
	.guard({ auth: true })
	.get("/preferences/defaults", () => profilesService.getPreferenceDefaults(), {
		response: { ...ROUTE_ERRORS.AUTH, 200: "profile.preferences.defaults" },
		detail: {
			operationId: "getPreferenceDefaults",
			summary: "Read the preference defaults",
			description: "Requires a session. The server defaults a profile falls back to when it has no stored preference overrides.",
		},
	});
