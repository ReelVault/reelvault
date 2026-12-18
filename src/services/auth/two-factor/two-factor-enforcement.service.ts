import { usersRepository } from "@/repositories/users/users.repository";
import { revokeUserSessions } from "@/services/auth/sessions/session-revocation.service";
import { isTwoFactorLoginAllowed } from "./two-factor.policy";

/**
 * Applies a 2FA enforcement change to existing credentials: accounts that the
 * new policy no longer allows to hold a session lose every session, socket,
 * stream and cached principal at once instead of on their next request.
 */
export async function enforceTwoFactorOnExistingSessions(): Promise<number> {
	const users = await usersRepository.selectMany();
	const nonCompliantIds = users.filter((user) => !isTwoFactorLoginAllowed(user)).map((user) => user.id);
	if (nonCompliantIds.length === 0) return 0;

	return await revokeUserSessions(nonCompliantIds);
}
