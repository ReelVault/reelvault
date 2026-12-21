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
import { realtimeService } from "@/modules/realtime/realtime.service";
import { type SessionActivity, sessionsRepository } from "@/repositories/auth/sessions.repository";
import { playlistsRepository } from "@/repositories/playlists/playlists.repository";
import { profilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { usersRepository } from "@/repositories/users/users.repository";
import { apiKeysService } from "@/services/admin/access/api-keys.service";
import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { runBeforeUserCreate, runBeforeUserDelete } from "@/services/auth/auth.hooks";
import { assertPasswordPolicy } from "@/services/auth/password/password-policy";
import { type ActionViewer, adminUserActions } from "@/services/auth/permissions/admin-actions.service";
import { quickConnectService } from "@/services/auth/quick-connect/quick-connect.service";
import { sessionPolicyCutoffs, type SessionPolicyInput } from "@/services/auth/sessions/session-policy.service";
import { endProfileStreams, revokeUserSession, revokeUserSessions } from "@/services/auth/sessions/session-revocation.service";
import { toSessionView } from "@/services/auth/sessions/sessions.service";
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
import { runBeforeProfileCreate } from "@/services/users/profiles/profile.hooks";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { hasEntry } from "@/utils/array/array.utils";
import { KeyedMutex } from "@/utils/async/concurrency.utils";
import { normalizeAccountRole } from "@/utils/auth/role.utils";
import { invalidateProfileResponseBodies } from "@/utils/cache/response-body.cache";
import { assertExists, assertFound, assertPresent, DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";
import { assertDateRange } from "@/utils/time/time.utils";

import { cleanupDeletedAccountFiles, removeProfileDownloads } from "./account-file-cleanup.service";
import {
	type AdminDeleteImpact,
	type AdminUserUpdate,
	applyAccountState,
	assertNotLastAdmin,
	assertSessionPolicyUpdate,
	previewAccountDeletion,
	previewProfileDeletion,
} from "./admin-account-state.service";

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

			const now = new Date();
			const policyByUser = new Map(data.map((user) => [user.id, sessionPolicyCutoffs(user, now)]));
			const [activity, isLastAdmin] = await Promise.all([
				sessionsRepository.findActivitySummaryByUserIds(
					data.map((user) => user.id),
					policyByUser,
					now,
				),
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

	private async activityOf(user: SessionPolicyInput & { id: string }): Promise<SessionActivity | undefined> {
		const now = new Date();

		return (
			await sessionsRepository.findActivitySummaryByUserIds([user.id], new Map([[user.id, sessionPolicyCutoffs(user, now)]]), now)
		).get(user.id);
	}

	/** The user's sessions that have not expired, newest first. Tokens are never returned. */
	async getSessions(userId: string, query: { page?: number; limit?: number }) {
		return await runSafely(this, "getSessions", async () => {
			const user = await usersRepository.findById(userId);
			assertFound(user, "User", userId);

			// The same policy window the session resolver enforces, so the admin list
			// never shows a session that can no longer authenticate.
			const page = await sessionsRepository.findActivePageByUserId(userId, query, sessionPolicyCutoffs(user, new Date()));

			return {
				...page,
				data: page.data.map((session) => toSessionView(session, user)),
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
			// Same rule as the caller's own session list: ending the session you are signed in
			// with is a sign-out, not a management action, and the bulk revoke excludes the
			// actor for the same reason.
			if (context?.sessionId === sessionId) {
				throw new DomainError("forbidden", "Use logout to revoke the current session", { code: "auth.current_session_revoke_forbidden" });
			}
			const user = await usersRepository.findById(userId);
			assertFound(user, "User", userId);
			assertFound(await sessionsRepository.findTokenByIdAndUserId({ sessionId, userId }), "Session", sessionId);
			// The bulk revoke refuses the last administrator; one session at a time must agree.
			// awaits: sequential — the last-admin check must refuse before the session is revoked.
			await assertNotLastAdmin(user);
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

			return toAdminUserWithActions(user, await this.activityOf(user), { viewer, isLastAdmin });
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
			assertPasswordPolicy(body.password);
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
			assertPasswordPolicy(body.newPassword);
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

			await applyAccountState(user, body, context);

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

	async previewDelete(userId: string, context?: AdminAuditContext): Promise<AdminDeleteImpact> {
		return await runSafely(this, "previewDelete", async () => await previewAccountDeletion(userId, context?.actorUserId));
	}

	async previewDeleteProfile(userId: string, profileId: string): Promise<AdminDeleteImpact> {
		return await runSafely(this, "previewDeleteProfile", async () => previewProfileDeletion(await this.getOwnedProfile(userId, profileId)));
	}

	private async applyDelete(userId: string, context?: AdminAuditContext): Promise<SuccessResponse> {
		return await runSafely(this, "delete", async () => {
			const user = await usersRepository.findById(userId);
			assertFound(user, "User", userId);
			if (user.id === context?.actorUserId)
				throw new DomainError("forbidden", "You cannot delete your own account", { code: "admin.self_delete_forbidden" });

			await assertNotLastAdmin(user);

			assertPresent(context?.headers, "Request headers are required to delete an admin user");
			// The profile read stays outside the revocation's transaction; the irreversible delete
			// runs only after every fallible step succeeded. A failed teardown leaves the account
			// intact and retryable. If the delete itself fails after the teardown, the account
			// survives signed out with its push devices gone: signing in again, or retrying the
			// delete, is the recovery. The reverse order left a deleted account with live sessions
			// and an error answer it could not undo.
			// awaits: sequential — ordered teardown, then delete
			const profiles = await profilesRepository.findByUserId(userId);
			// A plugin may refuse the deletion before anything is revoked or removed; the
			// hook sees the account and every profile the cascade takes with it.
			await runBeforeUserDelete({
				userId: user.id,
				email: user.email,
				name: user.name,
				role: normalizeAccountRole(user.role),
				profiles: profiles.map((profile) => ({ id: profile.id, name: profile.name })),
			});
			await Promise.all([removeProfileDownloads(profiles.map((profile) => profile.id)), revokeUserSessions([userId], context)]);
			// removeUser needs the caller's better-auth session; an API-key caller has
			// none, and the host has already authorized the actor above, so the record
			// is removed through the same internal cleanup directly.
			if (context.sessionId) await betterAuthApi.removeUser({ userId, headers: context.headers });
			else await betterAuthApi.removeUserRecord(userId);
			await usersRepository.clearNonAuditUserReferences(userId);
			// A principal cached between the revocation and the delete would outlive the account.
			apiKeysService.invalidateAuthenticateCache();
			// The cascade bypasses the repositories, so the caches of the deleted profiles are dropped here.
			for (const profile of profiles) {
				profilesRepository.invalidateCached(profile.id);
				profilePreferencesRepository.invalidateProfile(profile.id);
				invalidateProfileResponseBodies(profile.id);
			}
			// awaits: sequential — the account teardown finishes before the file sweeps read the database
			await quickConnectService.removeForUser(userId);
			// The account is gone: run the maintenance sweeps that would otherwise clean its
			// files on their daily or TTL pass, while the deleted profile ids are still known.
			await cleanupDeletedAccountFiles(profiles.map((profile) => profile.avatarUrl));
			// Every cascade profile is announced before the account deletion event.
			for (const profile of profiles) await pluginEventBus.emit("profile.deleted", { profileId: profile.id, userId });
			await pluginEventBus.emit("user.deleted", { userId });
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
			const policyChanged = body.policyId !== undefined && body.policyId !== profile.policyId;

			let updated = profile;
			if (hasEntry(payload)) updated = (await profilesRepository.updateAndRead(profile.id, payload)) ?? profile;
			// A live socket cached the profile's PIN/policy state at handshake; make it re-handshake from the new row.
			if (policyChanged || payload.pin !== undefined) realtimeService.disconnectProfile(profile.id);
			const updatedProfile = toAdminUserProfile(updated);
			recordAuditSafe(
				{
					action: "update",
					resourceType: "profile",
					resourceId: profileId,
					before: toAdminUserProfile(profile),
					after: updatedProfile,
					context,
				},
				this.logger,
			);

			return updatedProfile;
		});
	}

	async deleteProfile(userId: string, profileId: string, context?: AdminAuditContext): Promise<SuccessResponse> {
		return await runSafely(this, "deleteProfile", async () => {
			const profile = await this.getOwnedProfile(userId, profileId);
			// awaits: sequential — the profile row goes first, so a failed delete never ends its streams
			await removeProfileDownloads([profile.id]);
			await profilesRepository.deleteOwned({ profileId: profile.id, userId });
			await endProfileStreams(profile.id);
			await quickConnectService.removeForProfile(profile.id);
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
