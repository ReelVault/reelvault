import { describe, expect, test } from "bun:test";
import { insertSessions, insertUsers, selectSessions } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { sessionsRepository } from "./sessions.repository";

const db = useTestDatabase();

const liveExpiry = () => new Date(Date.now() + 60_000);
const expiredExpiry = () => new Date(Date.now() - 60_000);

async function seedUsers(): Promise<void> {
	await insertUsers(db.client(), [
		{ id: "user-1", name: "Alice", email: "alice@example.test", emailVerified: true },
		{ id: "user-2", name: "Bob", email: "bob@example.test", emailVerified: true },
	]);
}

async function remainingSessionIds(): Promise<string[]> {
	return (await selectSessions(db.client())).map((row) => row.id).toSorted();
}

describe("sessions repository", () => {
	test("ending the other sessions returns the ended ids and keeps the caller's and other users' sessions", async () => {
		await seedUsers();
		await insertSessions(db.client(), [
			{ id: "s-cur", userId: "user-1", token: "token-cur", expiresAt: liveExpiry() },
			{ id: "s-o1", userId: "user-1", token: "token-o1", expiresAt: liveExpiry() },
			{ id: "s-o2", userId: "user-1", token: "token-o2", expiresAt: liveExpiry() },
			{ id: "s-stranger", userId: "user-2", token: "token-stranger", expiresAt: liveExpiry() },
		]);

		const endedIds = await sessionsRepository.deleteOtherSessions({ userId: "user-1", currentSessionId: "s-cur" });

		expect(endedIds.toSorted()).toEqual(["s-o1", "s-o2"]);
		expect(await remainingSessionIds()).toEqual(["s-cur", "s-stranger"]);
	});

	test("ending the other sessions returns nothing and keeps the caller's session when no other session exists", async () => {
		await seedUsers();
		await insertSessions(db.client(), { id: "s-cur", userId: "user-1", token: "token-cur", expiresAt: liveExpiry() });

		const endedIds = await sessionsRepository.deleteOtherSessions({ userId: "user-1", currentSessionId: "s-cur" });

		expect(endedIds).toEqual([]);
		expect(await remainingSessionIds()).toEqual(["s-cur"]);
	});

	test("ending the other sessions ends every session of the user when the caller's session is not stored", async () => {
		await seedUsers();
		await insertSessions(db.client(), [
			{ id: "s-o1", userId: "user-1", token: "token-o1", expiresAt: liveExpiry() },
			{ id: "s-o2", userId: "user-1", token: "token-o2", expiresAt: liveExpiry() },
			{ id: "s-stranger", userId: "user-2", token: "token-stranger", expiresAt: liveExpiry() },
		]);

		const endedIds = await sessionsRepository.deleteOtherSessions({ userId: "user-1", currentSessionId: "missing" });

		expect(endedIds.toSorted()).toEqual(["s-o1", "s-o2"]);
		expect(await remainingSessionIds()).toEqual(["s-stranger"]);
	});

	test("ending the other sessions deletes an expired session without returning its id", async () => {
		await seedUsers();
		await insertSessions(db.client(), [
			{ id: "s-cur", userId: "user-1", token: "token-cur", expiresAt: liveExpiry() },
			{ id: "s-live", userId: "user-1", token: "token-live", expiresAt: liveExpiry() },
			{ id: "s-expired", userId: "user-1", token: "token-expired", expiresAt: expiredExpiry() },
		]);

		const endedIds = await sessionsRepository.deleteOtherSessions({ userId: "user-1", currentSessionId: "s-cur" });

		expect(endedIds.toSorted()).toEqual(["s-live"]);
		expect(await remainingSessionIds()).toEqual(["s-cur"]);
	});
});
