import { apiKeysRepository } from "@/repositories/auth/api-keys.repository";
import { sessionsRepository } from "@/repositories/auth/sessions.repository";
import { usersRepository } from "@/repositories/users/users.repository";
import { isTwoFactorLoginAllowed } from "@/services/auth/two-factor/two-factor.policy";
import { normalizeAccountRole } from "@/utils/auth/role.utils";
import { isSessionWithinPolicy } from "./session-policy.service";

export type RealtimeConnectionVerdict = "ok" | "reauthenticate" | "revoked";

/**
 * Whether an open realtime socket may stay open. The handshake checked the account once; a session that expires,
 * a ban that begins or a key that lapses afterwards must still end the socket.
 * `reauthenticate` means the credential behind the socket is gone (the client reconnects with whatever it holds now);
 * `revoked` means the account itself is blocked.
 */
export async function authorizeRealtimeConnection(connection: {
	userId: string;
	sessionId: string | null;
	apiKeyId: string | null;
}): Promise<RealtimeConnectionVerdict> {
	const now = new Date();
	const user = await usersRepository.findById(connection.userId);
	if (!user) return "revoked";
	if (user.banned && (!user.banExpires || new Date(user.banExpires).getTime() > now.getTime())) return "revoked";
	if (!isTwoFactorLoginAllowed({ ...user, role: normalizeAccountRole(user.role) })) return "reauthenticate";

	if (connection.apiKeyId) {
		const key = await apiKeysRepository.findById(connection.apiKeyId);
		if (!key || (key.expiresAt && key.expiresAt.getTime() <= now.getTime())) return "reauthenticate";

		return "ok";
	}
	if (connection.sessionId) {
		const session = await sessionsRepository.findForUser({ userId: connection.userId, sessionId: connection.sessionId });
		const active = session !== undefined && session.expiresAt.getTime() > now.getTime() && isSessionWithinPolicy(session, user, now);

		return active ? "ok" : "reauthenticate";
	}

	return "ok";
}
