import type { ActiveSessionsResponse, PaginationQuery } from "@reelvault/sdk/common";

import { betterAuthApi } from "@/integrations/better-auth/better-auth.api";
import { invalidateSessionCache } from "@/integrations/better-auth/better-auth.session-cache";
import { realtimeService } from "@/modules/realtime/realtime.service";
import { streamingManager } from "@/modules/streaming/runtime/streaming.manager";
import { sessionsRepository } from "@/repositories/auth/sessions.repository";
import { pushDevicesRepository } from "@/repositories/notifications/push-devices.repository";
import { usersRepository } from "@/repositories/users/users.repository";
import { recordSecurityEvent } from "@/services/admin/audit/security-audit.utils";
import { assertPresent, assertUserId, DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";

import { effectiveSessionExpiryMs, sessionPolicyCutoffs, type SessionPolicyInput } from "./session-policy.service";
import { revokeOtherUserSessions } from "./session-revocation.service";

const logger = createLogger("SessionsService");

/**
 * The public view of a session row: dates as ISO strings, tokens never included.
 * With the owner's policy, `expiresAt` is when the session actually stops working
 * (the earliest of Better Auth's sliding expiry and the account limits).
 */
export function toSessionView(
	session: {
		id: string;
		ipAddress: string | null;
		userAgent: string | null;
		createdAt: Date;
		updatedAt: Date;
		expiresAt: Date;
	},
	user?: SessionPolicyInput,
) {
	return {
		id: session.id,
		ipAddress: session.ipAddress ?? null,
		userAgent: session.userAgent ?? null,
		createdAt: session.createdAt.toISOString(),
		updatedAt: session.updatedAt.toISOString(),
		expiresAt: new Date(user === undefined ? session.expiresAt.getTime() : effectiveSessionExpiryMs(session, user)).toISOString(),
	};
}

export const sessionsService = {
	serviceName: "SessionsService",
	logger,

	async list(headers?: Headers, currentSessionId?: string, userId?: string, query?: PaginationQuery): Promise<ActiveSessionsResponse> {
		return await runSafely(sessionsService, "list", async () => {
			assertUserId(userId);
			assertPresent(headers, "Request headers are required to list sessions");

			const now = new Date();
			const user = await usersRepository.findById(userId);
			// Only sessions that can still resolve are listed: Better Auth's expiry alone
			// misses the account lifetime/idle limits the session resolver enforces.
			const sessions = await sessionsRepository.findActivePageByUserId(
				userId,
				query,
				user === undefined ? undefined : sessionPolicyCutoffs(user, now),
			);
			const data = sessions.data.map((session) => ({ ...toSessionView(session, user), isCurrent: session.id === currentSessionId }));

			return { ...sessions, data };
		});
	},

	async revoke(sessionId: string, headers?: Headers, currentSessionId?: string, userId?: string): Promise<{ success: boolean }> {
		return await runSafely(sessionsService, "revoke", async () => {
			assertUserId(userId);
			assertPresent(headers, "Request headers are required to revoke a session");
			if (sessionId === currentSessionId) {
				throw new DomainError("forbidden", "Use logout to revoke the current session", { code: "auth.current_session_revoke_forbidden" });
			}

			const token = await sessionsRepository.findTokenByIdAndUserId({ sessionId, userId });
			if (!token) {
				throw new DomainError("not_found", "Session not found", { code: "auth.session_not_found", params: { sessionId } });
			}

			await betterAuthApi.revokeSession({ token, headers });
			// A cached verification of this token would keep answering until the TTL ran out.
			invalidateSessionCache();
			// The phone behind the ended session cannot unregister itself, so its push device goes with it;
			// the account's other sessions keep their devices. A stream outlives the cookie that started it,
			// so the ended sign-in's playback (cast receivers included) ends with it, not only its socket below.
			await Promise.all([
				pushDevicesRepository.deleteForSession(sessionId),
				streamingManager.releaseSessionsForAuthSession(sessionId, "auth-session-revoked"),
			]);
			realtimeService.sendToSession(sessionId, "auth:session:revoked", { sessionId });
			// Actually terminate the socket — the event alone left it fully usable.
			realtimeService.disconnectAuthSession(sessionId);
			recordSecurityEvent(logger, {
				action: "delete",
				resourceType: "auth.session_revocation",
				resourceId: sessionId,
				after: { outcome: "revoked", reason: "user_revoked", userId },
				context: { actorUserId: userId, headers },
			});

			return { success: true };
		});
	},

	async revokeOthers(headers?: Headers, currentSessionId?: string, userId?: string): Promise<{ success: boolean }> {
		return await runSafely(sessionsService, "revokeOthers", async () => {
			assertUserId(userId);
			assertPresent(headers, "Request headers are required to revoke other sessions");
			assertPresent(currentSessionId, "Current session id is required to revoke other sessions");

			await revokeOtherUserSessions({ userId, currentSessionId }, { actorUserId: userId, headers });

			return { success: true };
		});
	},
};
