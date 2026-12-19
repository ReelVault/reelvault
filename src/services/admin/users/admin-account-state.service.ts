import { betterAuthApi } from "@/integrations/better-auth/better-auth.api";
import { usersRepository } from "@/repositories/users/users.repository";
import { apiKeysService } from "@/services/admin/access/api-keys.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import {
	MIN_SESSION_IDLE_SECONDS,
	MIN_SESSION_LIFETIME_SECONDS,
	serverSessionLifetimeSeconds,
} from "@/services/auth/sessions/session-policy.service";
import { revokeUserSessions } from "@/services/auth/sessions/session-revocation.service";
import { assertPresent, DomainError } from "@/utils/errors/domain.errors";

/** The account fields one admin update may change. */
export interface AdminUserUpdate {
	role?: "admin" | "user" | undefined;
	banned?: boolean | undefined;
	banReason?: string | null | undefined;
	sessionLifetimeSeconds?: number | null | undefined;
	sessionIdleSeconds?: number | null | undefined;
}

/** Rejects an out-of-range policy instead of silently tightening or extending it. */
export function assertSessionPolicyUpdate(body: AdminUserUpdate, currentLifetimeSeconds: number | null): void {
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

/** Demoting, banning or deleting the only remaining admin would lock the server out. */
export async function assertNotLastAdmin(user: { role: string }): Promise<void> {
	if (user.role !== "admin") return;

	const admins = await usersRepository.countActiveAdministrators();
	if (admins <= 1) throw new DomainError("conflict", "At least one administrator must remain", { code: "admin.last_admin_protected" });
}

/**
 * Role, block state and block reason of one update: the last-admin checks and the
 * revocation each write needs. Everything refusable is decided before the first write.
 */
export async function applyAccountState(
	user: { id: string; role: string; banned: boolean },
	body: AdminUserUpdate,
	context?: AdminAuditContext,
): Promise<void> {
	const userId = user.id;
	// A reason with no block to belong to is refused up front: answering 400 after a
	// role or ban write already happened would report failure for a changed account.
	const editsReason = body.banReason !== undefined && body.banned !== false;
	const freshBan = body.banned === true && !user.banned;
	if (editsReason && !user.banned && !freshBan) throw new DomainError("validation", "A ban reason requires the account to be blocked");

	// A ban locks the account out exactly like a demotion: both may remove the last usable administrator.
	if (user.role === "admin" && (body.role === "user" || freshBan)) await assertNotLastAdmin(user);

	assertPresent(context?.headers, "Request headers are required to update an admin user");
	if (body.role !== undefined && body.role !== user.role) {
		// awaits: sequential — the new role must be stored before its old sessions are revoked
		await betterAuthApi.setRole({ userId, role: body.role, headers: context.headers });
		await revokeUserSessions([userId], context);
	}

	if (freshBan) {
		// awaits: sequential — the ban must be stored before its credentials are revoked
		await betterAuthApi.banUser({ userId, banReason: body.banReason ?? undefined, headers: context.headers });
		// A ban must end every credential at once, not only cookies and push devices:
		// an API key is the owner's access and would otherwise come back on unban.
		await Promise.all([revokeUserSessions([userId], context), apiKeysService.revokeAllForUser(userId)]);
	}

	if (body.banned === false && user.banned) {
		// awaits: sequential — the unban must be stored before the stale sessions are revoked
		await betterAuthApi.unbanUser({ userId, headers: context.headers });
		await revokeUserSessions([userId], context);
	}

	// A fresh ban stored the reason through the auth adapter above.
	if (editsReason && user.banned) await usersRepository.updateBanReason(userId, body.banReason ?? null);
}
