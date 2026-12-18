import type {
	AdminCreateUser,
	AdminCreateUserProfile,
	AdminSetUserPassword,
	AdminUser,
	AdminUserProfile,
	AdminUsersPage,
	AdminUsersQuery,
	ProfilePreferences,
	SuccessResponse,
	UpdateProfilePreferences,
} from "@reelvault/sdk/common";
import { betterAuthApi } from "@/integrations/better-auth/better-auth.api";
import { createPageResponse, resolvePageParams } from "@/integrations/drizzle-orm/query/pagination.utils";
import { applyFields, parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { type SessionActivity, sessionsRepository } from "@/repositories/auth/sessions.repository";
import { playlistsRepository } from "@/repositories/playlists/playlists.repository";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { usersRepository } from "@/repositories/users/users.repository";
import { apiKeysService } from "@/services/admin/access/api-keys.service";
import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { runBeforeUserCreate } from "@/services/auth/auth.hooks";
import { type ActionViewer, adminUserActions } from "@/services/auth/permissions/admin-actions.service";
import {
	MIN_SESSION_IDLE_SECONDS,
	MIN_SESSION_LIFETIME_SECONDS,
	serverSessionLifetimeSeconds,
} from "@/services/auth/sessions/session-policy.service";
import { endProfileStreams, revokeUserSession, revokeUserSessions } from "@/services/auth/sessions/session-revocation.service";
import { toSessionView } from "@/services/auth/sessions/sessions.service";
import { runBeforeProfileCreate } from "@/services/users/profiles/profile.hooks";
import { assertPolicyExists } from "@/services/users/profiles/profile-policy.service";
import {
	clearProfilePreferences,
	readProfilePreferences,
	saveProfilePreferences,
} from "@/services/users/profiles/profile-preferences.service";
import {
	assertProfileFields,
	assertProfileNameAvailable,
	normalizeProfilePin,
	requireOwnedProfile,
} from "@/services/users/profiles/profile-writes.service";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { hasEntry } from "@/utils/array/array.utils";
import { KeyedMutex } from "@/utils/async/concurrency.utils";
import { assertExists, assertFound, assertPresent, DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";
import { assertDateRange } from "@/utils/time/time.utils";

interface AdminUserUpdate {
	role?: "admin" | "user" | undefined;
	banned?: boolean | undefined;
	banReason?: string | null | undefined;
	sessionLifetimeSeconds?: number | null | undefined;
	sessionIdleSeconds?: number | null | undefined;
}

/** Rejects an out-of-range policy instead of silently tightening or extending it. */
function assertSessionPolicyUpdate(body: AdminUserUpdate, currentLifetimeSeconds: number | null): void {
	const ceiling = serverSessionLifetimeSeconds();
	const lifetime = body.sessionLifetimeSeconds === undefined ? currentLifetimeSeconds : body.sessionLifetimeSeconds;
	const effectiveLifetime = lifetime ?? ceiling;
	if (
		body.sessionLifetimeSeconds !== undefined &&
		body.sessionLifetimeSeconds !== null &&
		(!Number.isInteger(body.sessionLifetimeSeconds) ||
			body.sessionLifetimeSeconds < MIN_SESSION_LIFETIME_SECONDS ||
			body.sessionLifetimeSeconds > ceiling)
	) {
		throw new DomainError("validation", "Session lifetime is outside the allowed range", {
			code: "admin.session_lifetime_invalid",
			params: { min: MIN_SESSION_LIFETIME_SECONDS, max: ceiling },
		});
	}
	if (
		body.sessionIdleSeconds !== undefined &&
		body.sessionIdleSeconds !== null &&
		(!Number.isInteger(body.sessionIdleSeconds) ||
			body.sessionIdleSeconds < MIN_SESSION_IDLE_SECONDS ||
			body.sessionIdleSeconds > effectiveLifetime)
	) {
		throw new DomainError("validation", "Session idle timeout is outside the allowed range", {
			code: "admin.session_idle_invalid",
			params: { min: MIN_SESSION_IDLE_SECONDS, max: effectiveLifetime },
		});
	}
}

interface AdminUserProfileUpdate {
	name?: string;
	avatarUrl?: string | null | undefined;
	pin?: string | null | undefined;
	policyId?: string | null | undefined;
}

interface AdminUserActionContext {
	viewer?: ActionViewer | undefined;
	isLastAdmin?: boolean | undefined;
}

function viewerFromContext(context: AdminAuditContext | undefined): ActionViewer | undefined {
	if (!context) return undefined;

	return { actorUserId: context.actorUserId, permissions: context.permissions ?? [] };
}

async function isLastAdminFor(viewer: ActionViewer | undefined): Promise<boolean> {
	if (!viewer) return false;

	return (await usersRepository.countActiveAdministrators()) <= 1;
}

function toAdminUserWithActions(user: AdminUserRow, activity: SessionActivity | undefined, context: AdminUserActionContext): AdminUser {
	const dto = toAdminUser(user, activity);
	if (!context.viewer) return dto;

	return {
		...dto,
		actions: adminUserActions({
			permissions: context.viewer.permissions,
			target: { role: dto.role },
			isSelf: context.viewer.actorUserId === dto.id,
			isLastAdmin: context.isLastAdmin === true,
		}),
	};
}

/**
 * Demoting, banning and deleting accounts check "is this the last administrator" and then write. Two such
 * changes running side by side both pass the check, so two administrators can remove each other and leave
 * none. One shared key runs them one after another.
 */
const accountChanges = new KeyedMutex();
const ACCOUNT_CHANGES_KEY = "admin-account-changes";

class AdminUsersService {
	readonly serviceName = "AdminUsersService";
	readonly logger = createLogger("AdminUsersService");

	async getAll(query: AdminUsersQuery, viewer?: ActionViewer): Promise<AdminUsersPage> {
		return await runSafely(this, "getAll", async () => {
			assertDateRange(query.createdFrom, query.createdTo, "createdFrom", "createdTo");
			assertDateRange(query.lastActiveFrom, query.lastActiveTo, "lastActiveFrom", "lastActiveTo");

			const pagination = resolvePageParams(query, { defaultLimit: 25 });
			const { total, data } = await usersRepository.findForAdministration(query, pagination);

			const [activity, isLastAdmin] = await Promise.all([
				sessionsRepository.findActivitySummaryByUserIds(data.map((user) => user.id)),
				isLastAdminFor(viewer),
			]);
			const fields = parseFields({ fields: query.fields });

			const meta = createPageResponse({ total, pagination });

			return {
				...meta,
				hasMore: meta.page < meta.totalPages,
				data: data.map((user) => applyFields(toAdminUserWithActions(user, activity.get(user.id), { viewer, isLastAdmin }), fields)),
			};
		});
	}

	private async activityOf(userId: string): Promise<SessionActivity | undefined> {
		return (await sessionsRepository.findActivitySummaryByUserIds([userId])).get(userId);
	}

	/** The user's sessions that have not expired, newest first. Tokens are never returned. */
	async getSessions(userId: string, query: { page?: number; limit?: number }) {
		return await runSafely(this, "getSessions", async () => {
			const user = await usersRepository.findById(userId);
			assertFound(user, "User", userId);

			const page = await sessionsRepository.findActivePageByUserId(userId, query);

			return {
				...page,
				data: page.data.map((session) => toSessionView(session)),
			};
		});
	}

	/** Ends one session, whoever owns it. */
	async revokeSessionById(sessionId: string, context?: AdminAuditContext) {
		const userId = await sessionsRepository.findUserIdById(sessionId);
		assertFound(userId, "Session", sessionId);

		return await this.revokeSession(userId, sessionId, context);
	}

	/** Ends one session of a user. */
	async revokeSession(userId: string, sessionId: string, context?: AdminAuditContext) {
		return await runSafely(this, "revokeSession", async () => {
			const revoked = await revokeUserSession(userId, sessionId, context);
			assertFound(revoked || undefined, "Session", sessionId);

			recordAuditSafe({ action: "delete", resourceType: "user_session", resourceId: sessionId, after: { userId }, context }, this.logger);

			return { success: true };
		});
	}

	async getById(userId: string, viewer?: ActionViewer): Promise<AdminUser> {
		return await runSafely(this, "getById", async () => {
			const user = await usersRepository.findById(userId);
			assertFound(user, "User", userId);
			const isLastAdmin = await isLastAdminFor(viewer);

			return toAdminUserWithActions(user, await this.activityOf(userId), { viewer, isLastAdmin });
		});
	}

	async getByIdWithProfiles(userId: string, viewer?: ActionViewer): Promise<{ user: AdminUser; profiles: AdminUserProfile[] }> {
		return await runSafely(this, "getByIdWithProfiles", async () => {
			const [user, profiles] = await Promise.all([usersRepository.findById(userId), profilesRepository.findByUserId(userId)]);
			assertFound(user, "User", userId);
			const isLastAdmin = await isLastAdminFor(viewer);

			return {
				user: toAdminUserWithActions(user, undefined, { viewer, isLastAdmin }),
				profiles: profiles.map((item) => toAdminUserProfile(item)),
			};
		});
	}

	async create(body: AdminCreateUser, context?: AdminAuditContext): Promise<AdminUser> {
		return await runSafely(this, "create", async () => {
			assertPresent(context?.headers, "Request headers are required to create an admin user");
			const existing = await usersRepository.findByEmail(body.email);
			if (existing) throw new DomainError("conflict", "User with this email already exists", { code: "admin.user_email_conflict" });

			// The hook runs before Better Auth stores the account, and outside any lock.
			const account = await runBeforeUserCreate({ email: body.email, name: body.name, role: body.role ?? "user" });
			const result = await betterAuthApi.createUser({
				name: account.name,
				email: body.email,
				password: body.password,
				role: account.role,
				headers: context.headers,
			});

			const user = await usersRepository.findById(result.user.id);
			assertFound(user, "User", result.user.id);
			pluginEventBus.publish("user.created", { userId: user.id });
			recordAuditSafe(
				{
					action: "create",
					resourceType: "user",
					resourceId: user.id,
					after: user,
					context,
				},
				this.logger,
			);

			const viewer = viewerFromContext(context);
			const isLastAdmin = await isLastAdminFor(viewer);

			return toAdminUserWithActions(user, undefined, { viewer, isLastAdmin });
		});
	}

	async setPassword(userId: string, body: AdminSetUserPassword, context?: AdminAuditContext): Promise<SuccessResponse> {
		return await runSafely(this, "setPassword", async () => {
			const user = await usersRepository.findById(userId);
			assertFound(user, "User", userId);
			assertPresent(context?.headers, "Request headers are required to set a user password");

			// awaits: sequential — sessions are revoked only after the password has changed
			await betterAuthApi.setUserPassword({ userId, newPassword: body.newPassword, headers: context.headers });
			// A stolen session token or integration key must not survive a password reset.
			await revokeUserSessions([userId], context);
			await apiKeysService.revokeAllForUser(userId);
			pluginEventBus.publish("user.password-changed", { userId });
			recordAuditSafe(
				{
					action: "update",
					resourceType: "user",
					resourceId: userId,
					context,
				},
				this.logger,
			);

			return { success: true };
		});
	}

	async update(userId: string, body: AdminUserUpdate, context?: AdminAuditContext): Promise<AdminUser> {
		return await accountChanges.runExclusive(ACCOUNT_CHANGES_KEY, () => this.applyUpdate(userId, body, context));
	}

	private async applyUpdate(userId: string, body: AdminUserUpdate, context?: AdminAuditContext): Promise<AdminUser> {
		return await runSafely(this, "update", async () => {
			const user = await usersRepository.findById(userId);
			assertFound(user, "User", userId);
			if (user.id === context?.actorUserId && (body.role === "user" || body.banned)) {
				throw new DomainError("forbidden", "You cannot remove your own administrative access", { code: "admin.self_demotion_forbidden" });
			}

			if (user.role === "admin" && body.role === "user") {
				await this.assertNotLastAdmin(user);
			}

			assertPresent(context?.headers, "Request headers are required to update an admin user");
			if (body.role !== undefined && body.role !== user.role) {
				// awaits: sequential — the new role must be stored before its old sessions are revoked
				await betterAuthApi.setRole({ userId, role: body.role, headers: context.headers });
				await revokeUserSessions([userId], context);
			}

			if (body.banned === true && !user.banned) {
				// awaits: sequential — the ban must be stored before its sessions are revoked
				await betterAuthApi.banUser({ userId, banReason: body.banReason ?? undefined, headers: context.headers });
				await revokeUserSessions([userId], context);
			}

			if (body.banned === false && user.banned) {
				// awaits: sequential — the unban must be stored before the stale sessions are revoked
				await betterAuthApi.unbanUser({ userId, headers: context.headers });
				await revokeUserSessions([userId], context);
			}

			assertSessionPolicyUpdate(body, user.sessionLifetimeSeconds ?? null);
			// awaits: sequential — the new policy must be stored before the audit reads the row back
			await this.applySessionPolicy(userId, body, context);
			const updated = await usersRepository.findById(userId);
			assertFound(updated, "User", userId);
			recordAuditSafe(
				{
					action: "update",
					resourceType: "user",
					resourceId: userId,
					before: user,
					after: updated,
					context,
				},
				this.logger,
			);
			publishAccountUpdate(userId, body, user);

			const viewer = viewerFromContext(context);
			const isLastAdmin = await isLastAdminFor(viewer);

			return toAdminUserWithActions(updated, undefined, { viewer, isLastAdmin });
		});
	}

	/** Any policy change revokes live sessions so old limits cannot linger. */
	private async applySessionPolicy(userId: string, body: AdminUserUpdate, context?: AdminAuditContext): Promise<void> {
		if (body.sessionLifetimeSeconds === undefined && body.sessionIdleSeconds === undefined) return;

		// awaits: sequential — the new limits must be stored before old sessions are revoked
		await usersRepository.updateSessionPolicy(userId, {
			...(body.sessionLifetimeSeconds === undefined ? {} : { sessionLifetimeSeconds: body.sessionLifetimeSeconds }),
			...(body.sessionIdleSeconds === undefined ? {} : { sessionIdleSeconds: body.sessionIdleSeconds }),
		});
		await revokeUserSessions([userId], context);
	}

	async delete(userId: string, context?: AdminAuditContext): Promise<SuccessResponse> {
		return await accountChanges.runExclusive(ACCOUNT_CHANGES_KEY, () => this.applyDelete(userId, context));
	}

	private async applyDelete(userId: string, context?: AdminAuditContext): Promise<SuccessResponse> {
		return await runSafely(this, "delete", async () => {
			const user = await usersRepository.findById(userId);
			assertFound(user, "User", userId);
			if (user.id === context?.actorUserId)
				throw new DomainError("forbidden", "You cannot delete your own account", { code: "admin.self_delete_forbidden" });

			await this.assertNotLastAdmin(user);

			assertPresent(context?.headers, "Request headers are required to delete an admin user");
			// awaits: sequential — the account is removed before its sessions and cached principals are revoked
			await betterAuthApi.removeUser({ userId, headers: context.headers });
			// Deletion cascades to the key rows, but cached principals would resurrect the
			// owner's keys and sign-ins until their TTL, and its streams and sockets
			// would outlive it until the next revalidation sweep — session revocation
			// drops the caches and ends playback and sockets with the account.
			await revokeUserSessions([userId], context);
			pluginEventBus.publish("user.deleted", { userId });
			recordAuditSafe(
				{
					action: "delete",
					resourceType: "user",
					resourceId: userId,
					before: user,
					context,
				},
				this.logger,
			);

			return { success: true };
		});
	}

	async getProfiles(userId: string): Promise<AdminUserProfile[]> {
		return await runSafely(this, "getProfiles", async () => {
			const userExists = await usersRepository.isExists({ primaryId: userId });
			assertExists(userExists, "User", userId);

			const profiles = await profilesRepository.findByUserId(userId);

			return profiles.map((item) => toAdminUserProfile(item));
		});
	}

	async createProfile(userId: string, body: AdminCreateUserProfile, context?: AdminAuditContext): Promise<AdminUserProfile> {
		return await runSafely(this, "createProfile", async () => {
			assertProfileFields(body);
			assertExists(await usersRepository.isExists({ primaryId: userId }), "User", userId);
			// A policy's creation block applies to a profile acting for itself; an
			// administrator does not act from a profile, so it never applies here.
			// awaits: sequential — the policy and name are refused before any PIN work
			await assertPolicyExists(body.policyId);
			// The hook may rename the profile, so the name check below runs on its result and before any write.
			const name = await runBeforeProfileCreate({ userId, name: body.name });
			await assertProfileNameAvailable({ userId, name });
			const pin = await normalizeProfilePin(body.pin, "clear");

			const profile = await profilesRepository.createAndRead(userId, {
				name,
				policyId: body.policyId ?? null,
				...(pin === undefined || pin === null ? {} : { pin }),
				...(body.avatarUrl ? { avatarUrl: body.avatarUrl } : {}),
			});
			assertFound(profile, "Profile", body.name);
			// Every profile owns its system default list from the moment it exists.
			await playlistsRepository.ensureDefaultForProfile(profile.id);
			const created = toAdminUserProfile(profile);
			pluginEventBus.publish("profile.created", { profileId: profile.id, userId });
			recordAuditSafe(
				{
					action: "create",
					resourceType: "profile",
					resourceId: profile.id,
					after: created,
					context,
				},
				this.logger,
			);

			return created;
		});
	}

	async getProfilePreferences(userId: string, profileId: string): Promise<ProfilePreferences> {
		return await runSafely(this, "getProfilePreferences", async () => {
			const profile = await this.getOwnedProfile(userId, profileId);

			return await readProfilePreferences(profile.id);
		});
	}

	async updateProfilePreferences(
		userId: string,
		profileId: string,
		body: UpdateProfilePreferences,
		context?: AdminAuditContext,
	): Promise<ProfilePreferences> {
		return await runSafely(this, "updateProfilePreferences", async () => {
			const profile = await this.getOwnedProfile(userId, profileId);
			const preferences = await saveProfilePreferences(profile.id, body);
			recordAuditSafe(
				{
					action: "update",
					resourceType: "profile",
					resourceId: profile.id,
					after: preferences,
					context,
				},
				this.logger,
			);

			return preferences;
		});
	}

	async resetProfilePreferences(userId: string, profileId: string, context?: AdminAuditContext): Promise<ProfilePreferences> {
		return await runSafely(this, "resetProfilePreferences", async () => {
			const profile = await this.getOwnedProfile(userId, profileId);
			const preferences = await clearProfilePreferences(profile.id);
			recordAuditSafe(
				{
					action: "delete",
					resourceType: "profile",
					resourceId: profile.id,
					after: preferences,
					context,
				},
				this.logger,
			);

			return preferences;
		});
	}

	async updateProfile(
		userId: string,
		profileId: string,
		body: AdminUserProfileUpdate,
		context?: AdminAuditContext,
	): Promise<AdminUserProfile> {
		return await runSafely(this, "updateProfile", async () => {
			assertProfileFields(body);
			const profile = await this.getOwnedProfile(userId, profileId);
			if (body.name !== undefined && body.name !== profile.name) {
				await assertProfileNameAvailable({ userId, name: body.name, excludeId: profile.id });
			}

			if (body.policyId !== undefined) await assertPolicyExists(body.policyId);
			const payload: AdminUserProfileUpdate = { ...body };
			if (body.pin !== undefined) payload.pin = await normalizeProfilePin(body.pin, "clear");

			let updated = profile;
			if (hasEntry(payload)) {
				updated = (await profilesRepository.updateAndRead(profile.id, payload)) ?? profile;
			}
			recordAuditSafe(
				{
					action: "update",
					resourceType: "profile",
					resourceId: profileId,
					before: toAdminUserProfile(profile),
					after: toAdminUserProfile(updated),
					context,
				},
				this.logger,
			);

			return toAdminUserProfile(updated);
		});
	}

	async deleteProfile(userId: string, profileId: string, context?: AdminAuditContext): Promise<SuccessResponse> {
		return await runSafely(this, "deleteProfile", async () => {
			const profile = await this.getOwnedProfile(userId, profileId);
			// awaits: sequential — the profile row goes first, so a failed delete never ends its streams
			await profilesRepository.deleteOwned({ profileId: profile.id, userId });
			await endProfileStreams(profile.id);
			pluginEventBus.publish("profile.deleted", { profileId: profile.id, userId });
			recordAuditSafe(
				{ action: "delete", resourceType: "profile", resourceId: profileId, before: toAdminUserProfile(profile), context },
				this.logger,
			);

			return { success: true };
		});
	}

	private async getOwnedProfile(userId: string, profileId: string) {
		return await requireOwnedProfile({ userId, profileId, onForeign: "not_found" });
	}

	/** Demoting or deleting the only remaining admin would lock the server out. */
	private async assertNotLastAdmin(user: { role: string }): Promise<void> {
		if (user.role !== "admin") return;

		const admins = await usersRepository.countActiveAdministrators();
		if (admins <= 1) throw new DomainError("conflict", "At least one administrator must remain", { code: "admin.last_admin_protected" });
	}
}

type AdminUserRow = NonNullable<Awaited<ReturnType<typeof usersRepository.selectFirst>>>;

/** Announces an admin update once it is stored: the account changed, and its ban state too when it flipped. */
function publishAccountUpdate(userId: string, body: AdminUserUpdate, before: AdminUserRow): void {
	pluginEventBus.publish("user.updated", { userId });
	if (body.banned !== undefined && body.banned !== before.banned) pluginEventBus.publish("user.banned", { userId, banned: body.banned });
}

function toAdminUser(user: AdminUserRow, activity?: SessionActivity): AdminUser {
	return {
		id: user.id,
		name: user.name,
		email: user.email,
		role: user.role === "admin" ? "admin" : "user",
		banned: user.banned,
		banReason: user.banReason,
		banExpires: user.banExpires?.toISOString() ?? null,
		twoFactorEnabled: user.twoFactorEnabled,
		sessionLifetimeSeconds: user.sessionLifetimeSeconds,
		sessionIdleSeconds: user.sessionIdleSeconds,
		createdAt: user.createdAt.toISOString(),
		updatedAt: user.updatedAt.toISOString(),
		lastActiveAt: activity?.lastActiveAt?.toISOString() ?? null,
		activeSessionCount: activity?.activeSessionCount ?? 0,
	};
}

function toAdminUserProfile(profile: NonNullable<Awaited<ReturnType<typeof profilesRepository.selectFirst>>>): AdminUserProfile {
	return {
		id: profile.id,
		userId: profile.userId,
		name: profile.name,
		avatarUrl: profile.avatarUrl,
		hasPin: Boolean(profile.pin),
		policyId: profile.policyId,
		createdAt: profile.createdAt.toISOString(),
		updatedAt: profile.updatedAt.toISOString(),
	};
}

export const adminUsersService = new AdminUsersService();
