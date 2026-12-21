import { auth } from "@/integrations/better-auth/better-auth.config";
import { profileSessionLocksRepository } from "@/repositories/users/profiles/profile-session-locks.repository";

import { type MethodStub, stubMethod } from "./method-stub.helper";

// The resolver checks the per-user lifetime against the current clock, so the
// stub must be recent whenever it is installed, not a fixed historical date.
const signedInAt = () => new Date(Date.now() - 60_000);

/**
 * Makes better-auth report `userId` as the signed-in user for the rest of the test. Push the returned stub into the
 * file's `stubs` list and restore it in `afterEach`.
 */
export function stubSignedInSession(userId: string, role = "user"): MethodStub {
	return stubMethod(auth.api, "getSession", async () => ({
		user: {
			id: userId,
			name: "User",
			email: `${userId}@example.com`,
			emailVerified: true,
			image: null,
			createdAt: signedInAt(),
			updatedAt: signedInAt(),
			role,
			twoFactorEnabled: false,
			banned: false,
		},
		session: {
			id: `${userId}-session`,
			userId,
			expiresAt: new Date("2099-01-02T03:04:05.000Z"),
			createdAt: signedInAt(),
			updatedAt: signedInAt(),
		},
	}));
}

/**
 * For suites that stub the repositories instead of opening a test database: the
 * session resolver also asks whether the session is held in a switch-locked
 * profile, and this answers "no" without a database.
 */
export function stubNoProfileSessionLocks(): MethodStub {
	return stubMethod(profileSessionLocksRepository, "findProfileId", async () => null);
}
