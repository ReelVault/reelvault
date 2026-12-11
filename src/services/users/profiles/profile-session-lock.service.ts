import { profileSessionLocksRepository } from "@/repositories/users/profiles/profile-session-locks.repository";
import { type ProfileRow, profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { resolvePolicyById } from "./profile-policy.service";

/**
 * Keeps a switch-locked profile active for its sign-in session on the server.
 * The profile cookie is only a client hint: without this, removing it or
 * pointing it at a profile without a PIN would leave the locked profile.
 */
export const profileSessionLockService = {
	/**
	 * The profile the session is held in, or null. A lock whose profile left the
	 * account or no longer runs under a switch-locking policy is released here,
	 * so an administrator's change takes effect on the next request.
	 */
	async lockedProfile(sessionId: string | undefined, userId: string): Promise<ProfileRow | null> {
		if (!sessionId) return null;
		const profileId = await profileSessionLocksRepository.findProfileId(sessionId);
		if (!profileId) return null;

		const profile = await profilesRepository.findByPrimaryIdCached(profileId);
		const stillLocked = profile?.userId === userId && (await resolvePolicyById(profile.policyId)).lockSwitching;
		if (!(profile && stillLocked)) {
			await profileSessionLocksRepository.release(sessionId);

			return null;
		}

		return profile;
	},

	/** After a permitted switch: entering a switch-locked profile locks the session, any other target releases it. */
	async recordSwitch(sessionId: string | undefined, target: ProfileRow): Promise<void> {
		if (!sessionId) return;
		const policy = await resolvePolicyById(target.policyId);
		if (policy.lockSwitching) {
			await profileSessionLocksRepository.lock(sessionId, target.id);
		} else {
			await profileSessionLocksRepository.release(sessionId);
		}
	},
};
