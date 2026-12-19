import { invalidateSessionCache } from "@/integrations/better-auth/better-auth.session-cache";
import { realtimeService } from "@/modules/realtime/realtime.service";
import { streamingManager } from "@/modules/streaming/runtime/streaming.manager";
import { sessionsRepository } from "@/repositories/auth/sessions.repository";
import { pushDevicesRepository } from "@/repositories/notifications/push-devices.repository";
import { unitOfWorkRepository } from "@/repositories/shared/unit-of-work.repository";
import { apiKeysService } from "@/services/admin/access/api-keys.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { recordSecurityEvent } from "@/services/admin/audit/security-audit.utils";
import { createLogger } from "@/utils/logging/logger.utils";

const logger = createLogger("SessionRevocation");

export function auditSessionRevocation(resourceId: string, after: Record<string, unknown>, context?: AdminAuditContext): void {
	recordSecurityEvent(logger, {
		action: "delete",
		resourceType: "auth.session_revocation",
		resourceId,
		after: { outcome: "revoked", ...after },
		context,
	});
}

/**
 * Ends every session of the users. The rows and the users' push devices go first,
 * then the cached session verifications (a cached hit would keep a revoked token
 * alive for the cache TTL) and the cached API-key principals (a cached principal
 * would keep a banned or demoted account's keys alive for its TTL) and finally
 * the open sockets. A phone whose session has ended cannot unregister itself, so
 * its device goes with the session.
 */
export async function revokeUserSessions(userIds: string[], context?: AdminAuditContext): Promise<number> {
	const revoked = await unitOfWorkRepository.run(async (tx) => {
		const ended = await sessionsRepository.deleteForUsers(userIds, tx);
		await pushDevicesRepository.deleteForUsers(userIds, tx);

		return ended;
	});
	invalidateSessionCache();
	apiKeysService.invalidateAuthenticateCache();
	// A stream outlives the cookie that started it: a cast receiver holding a link keeps pulling segments
	// until the session ends, so a revoked account loses its live playback together with its sign-in.
	await Promise.all(userIds.map((userId) => streamingManager.releaseSessionsForUser(userId, "admin.account-revoked")));
	for (const userId of userIds) {
		// A user-wide revocation has no single session id; every socket of that
		// user is about to close and the client only needs the event to clear auth.
		realtimeService.sendToUser(userId, "auth:session:revoked", { sessionId: "", userId });
		realtimeService.disconnectUser(userId);
	}
	if (revoked > 0) {
		auditSessionRevocation(
			userIds.length === 1 ? (userIds[0] ?? "unknown") : "bulk",
			{
				reason: "all_sessions",
				sessionCount: revoked,
				...(userIds.length > 1 ? { userIds: [...userIds] } : {}),
			},
			context,
		);
	}

	return revoked;
}

/**
 * Keeps at most `maxSessions` active sessions of the account, ending the oldest
 * ones with the same device, stream, socket and cache cleanup as a revocation.
 * The just-completed login (when named) is always kept.
 */
export async function evictExcessSessions(
	{ userId, currentSessionId }: { userId: string; currentSessionId?: string | undefined },
	maxSessions: number,
	context?: AdminAuditContext,
): Promise<number> {
	if (maxSessions < 1) return 0;
	const activeIds = await sessionsRepository.findActiveIdsByUserId(userId);
	const currentActive = currentSessionId !== undefined && activeIds.includes(currentSessionId);
	const otherIds = activeIds.filter((id) => id !== currentSessionId);
	const keptOthers = Math.max(0, maxSessions - (currentActive ? 1 : 0));
	const excessIds = otherIds.slice(keptOthers);
	if (excessIds.length === 0) return 0;

	const endedIds = await unitOfWorkRepository.run(async (tx) => {
		const ended = await sessionsRepository.deleteByIdsForUser({ userId, sessionIds: excessIds }, tx);
		await pushDevicesRepository.deleteForSessions(ended, tx);

		return ended;
	});
	invalidateSessionCache();
	for (const sessionId of endedIds) {
		realtimeService.sendToSession(sessionId, "auth:session:revoked", { sessionId, userId });
		realtimeService.disconnectAuthSession(sessionId);
	}
	await Promise.all(endedIds.map((sessionId) => streamingManager.releaseSessionsForAuthSession(sessionId, "auth-session-revoked")));
	if (endedIds.length > 0) {
		auditSessionRevocation(userId, { reason: "session_cap", sessionCount: endedIds.length, maxSessions }, context);
	}

	return endedIds.length;
}

/**
 * Ends every session of the user except the caller's, with the same cache and socket cleanup as {@link revokeUserSessions}.
 * The push devices belonging to the ended sessions go too; the caller's session keeps its device.
 */
export async function revokeOtherUserSessions(
	{ userId, currentSessionId }: { userId: string; currentSessionId: string },
	context?: AdminAuditContext,
): Promise<void> {
	const revokedSessionIds = await unitOfWorkRepository.run(async (tx) => {
		const ended = await sessionsRepository.deleteOtherSessions({ userId, currentSessionId }, tx);
		await pushDevicesRepository.deleteOtherForUser({ userId, currentSessionId }, tx);

		return ended;
	});
	await cleanUpEndedSessions({ userId, currentSessionId, endedSessionIds: revokedSessionIds });
	if (revokedSessionIds.length > 0) {
		auditSessionRevocation(
			userId,
			{ reason: "other_sessions", sessionCount: revokedSessionIds.filter((sessionId) => sessionId !== currentSessionId).length },
			context,
		);
	}
}

/**
 * Ends the sessions a password change left behind. Better Auth has already deleted every session of the account and opened
 * a new one for the caller (`revokeOtherSessions` is forced on for the change), so the rows are gone. The push devices, the
 * cache and the sockets are left to end here.
 */
export async function endSessionsAfterPasswordChange(
	{
		userId,
		currentSessionId,
		endedSessionIds,
	}: {
		userId: string;
		currentSessionId: string;
		endedSessionIds: readonly string[];
	},
	context?: AdminAuditContext,
): Promise<void> {
	// Better Auth has already ended the sessions, so a failed push-device removal must not
	// skip the cleanup below: the cached sign-ins and open sockets of the ended sessions
	// would outlive it until their TTL. Remember the failure, clean up unconditionally,
	// then let the failure reach the caller.
	let failure: unknown;
	let failed = false;
	try {
		await pushDevicesRepository.deleteForUsers([userId]);
	} catch (error) {
		failed = true;
		failure = error;
	}
	await cleanUpEndedSessions({ userId, currentSessionId, endedSessionIds });
	auditSessionRevocation(
		userId,
		{ reason: "password_changed", sessionCount: endedSessionIds.filter((sessionId) => sessionId !== currentSessionId).length },
		context,
	);

	if (failed) throw failure;
}

/**
 * The steps that follow the session rows: the cached verifications, the revoked event of each ended session, the sockets
 * and the playback streams started under the ended sessions.
 * The caller's own socket is spared: closing it with an auth close code would make the app sign the caller out. A socket that
 * stays open after a password change keeps the id of the session it was opened with, so a later revocation of the caller's
 * new session by id does not reach it. The caller's stream is spared the same way.
 */
async function cleanUpEndedSessions({
	userId,
	currentSessionId,
	endedSessionIds,
}: {
	userId: string;
	currentSessionId: string;
	endedSessionIds: readonly string[];
}): Promise<void> {
	invalidateSessionCache();
	// Each revoked socket hears about it before it closes; the current session is spared by both the event and the disconnect.
	for (const sessionId of endedSessionIds) {
		if (sessionId !== currentSessionId) realtimeService.sendToSession(sessionId, "auth:session:revoked", { sessionId, userId });
	}
	realtimeService.disconnectUser(userId, currentSessionId);
	// A stream outlives the cookie that started it: without this, a cast receiver of an
	// ended session keeps pulling segments until the link expires. The caller's stream
	// is spared like its socket above (after a password change it still carries the
	// rotated-away auth session id); dropping this filter ends it too. The sweep is
	// user-scoped, not the id list: a session created between reading the ids and
	// Better Auth ending them is already gone from the table but can still own a stream.
	await streamingManager.releaseAuthSessionsForUserExcept(userId, currentSessionId, "auth-session-revoked");
}

/**
 * Ends one session of a user, with the same cache and socket cleanup as {@link revokeUserSessions}. Only the push device
 * bound to that session goes, when a session was actually ended; another session's device stays. `keepPushDevices` leaves
 * even that device in place (an unredeemed pairing whose session never reached a phone).
 */
export async function revokeUserSession(
	userId: string,
	sessionId: string,
	context?: AdminAuditContext,
	options: { keepPushDevices?: boolean } = {},
): Promise<boolean> {
	const revoked = await unitOfWorkRepository.run(async (tx) => {
		const ended = await sessionsRepository.deleteForUser({ userId, sessionId }, tx);
		if (ended && !options.keepPushDevices) await pushDevicesRepository.deleteForSession(sessionId, tx);

		return ended;
	});
	invalidateSessionCache();
	// Only a session that was actually this user's to end loses its streams: ending a
	// foreign session id must not kill streams started under it by its real owner.
	if (revoked) await streamingManager.releaseSessionsForAuthSession(sessionId, "auth-session-revoked");
	realtimeService.sendToSession(sessionId, "auth:session:revoked", { sessionId, userId });
	realtimeService.disconnectAuthSession(sessionId);
	if (revoked) auditSessionRevocation(sessionId, { reason: "single_session", userId }, context);

	return revoked;
}

/** Ends the streams a deleted profile started: a cast receiver keeps pulling segments under it (its missing policy resolves unrestricted) until it stops. */
export async function endProfileStreams(profileId: string): Promise<void> {
	await streamingManager.releaseSessionsForProfile(profileId, "profile-deleted");
}

/**
 * Ends what a sign-out leaves behind for the session that just ended: its push device (the phone behind
 * that sign-in), the playback streams started under it (cast receivers included, which would otherwise
 * keep pulling segments until the link expires) and its open sockets. The account's other sessions keep
 * their devices and streams. Better Auth has already deleted the session row and the cached
 * verifications are dropped by the sign-out itself.
 */
export async function endSignedOutSession(
	{ userId, sessionId }: { userId: string; sessionId: string },
	context?: AdminAuditContext,
): Promise<void> {
	await Promise.all([
		pushDevicesRepository.deleteForSession(sessionId),
		streamingManager.releaseSessionsForAuthSession(sessionId, "auth-session-revoked"),
	]);
	realtimeService.sendToSession(sessionId, "auth:session:revoked", { sessionId, userId });
	realtimeService.disconnectAuthSession(sessionId);
	auditSessionRevocation(sessionId, { reason: "logout", userId }, context);
}
