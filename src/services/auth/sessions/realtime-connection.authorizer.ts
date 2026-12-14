import { apiKeysRepository } from "@/repositories/auth/api-keys.repository";
import { sessionsRepository } from "@/repositories/auth/sessions.repository";
import { usersRepository } from "@/repositories/users/users.repository";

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
	const user = await usersRepository.findById(connection.userId);
	if (!user) return "revoked";
	if (user.banned && (!user.banExpires || new Date(user.banExpires).getTime() > Date.now())) return "revoked";

	if (connection.apiKeyId) {
		const key = await apiKeysRepository.findById(connection.apiKeyId);
		if (!key || (key.expiresAt && key.expiresAt.getTime() <= Date.now())) return "reauthenticate";

		return "ok";
	}
	if (connection.sessionId) {
		const active = await sessionsRepository.isActive({ userId: connection.userId, sessionId: connection.sessionId });

		return active ? "ok" : "reauthenticate";
	}

	return "ok";
}
