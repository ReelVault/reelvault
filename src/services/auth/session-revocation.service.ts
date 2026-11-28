import { invalidateSessionCache } from "@/integrations/better-auth/better-auth.session-cache";
import { realtimeService } from "@/modules/realtime/realtime.service";
import { sessionsRepository } from "@/repositories/sessions.repository";

/**
 * Ends every session of the users. The rows go first, then the cached session
 * verifications (a cached hit would keep a revoked token alive for the cache TTL)
 * and finally the open sockets.
 */
export async function revokeUserSessions(userIds: string[]): Promise<number> {
	const revoked = await sessionsRepository.deleteForUsers(userIds);
	invalidateSessionCache();
	for (const userId of userIds) {
		// A user-wide revocation has no single session id; every socket of that
		// user is about to close and the client only needs the event to clear auth.
		realtimeService.sendToUser(userId, "auth:session:revoked", { sessionId: "", userId });
		realtimeService.disconnectUser(userId);
	}

	return revoked;
}

/** Ends one session of a user, with the same cache and socket cleanup as {@link revokeUserSessions}. */
export async function revokeUserSession(userId: string, sessionId: string): Promise<boolean> {
	const revoked = await sessionsRepository.deleteForUser({ userId, sessionId });
	invalidateSessionCache();
	realtimeService.sendToSession(sessionId, "auth:session:revoked", { sessionId, userId });
	realtimeService.disconnectAuthSession(sessionId);

	return revoked;
}
