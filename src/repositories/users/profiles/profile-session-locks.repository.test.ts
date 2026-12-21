import { expect, test } from "bun:test";

import { insertProfiles, insertProfileSessionLocks, insertSessions, insertUsers } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { profileSessionLocksRepository } from "./profile-session-locks.repository";

const db = useTestDatabase();

async function seedSession(): Promise<void> {
	await insertUsers(db.client(), { id: "user-lock", name: "Lee", email: "lee-lock@example.test", emailVerified: true });
	await insertProfiles(db.client(), { id: "profile-lock", userId: "user-lock", name: "Lee" });
	await insertSessions(db.client(), {
		id: "session-lock",
		userId: "user-lock",
		token: "token-lock",
		expiresAt: new Date(Date.now() + 60_000),
	});
}

test("a session with no lock stays unlocked from the cache until the entry is invalidated", async () => {
	await seedSession();

	expect(await profileSessionLocksRepository.findProfileId("session-lock")).toBeNull();

	await insertProfileSessionLocks(db.client(), { sessionId: "session-lock", profileId: "profile-lock" });

	expect(await profileSessionLocksRepository.findProfileId("session-lock")).toBeNull();

	profileSessionLocksRepository.invalidateAll();

	expect(await profileSessionLocksRepository.findProfileId("session-lock")).toBe("profile-lock");
});

test("locking and releasing a session takes effect on the next read", async () => {
	await seedSession();

	await profileSessionLocksRepository.lock("session-lock", "profile-lock");
	expect(await profileSessionLocksRepository.findProfileId("session-lock")).toBe("profile-lock");

	await profileSessionLocksRepository.release("session-lock");
	expect(await profileSessionLocksRepository.findProfileId("session-lock")).toBeNull();
});
