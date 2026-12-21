import { describe, expect, test } from "bun:test";

import { insertSessions, insertUsers, selectSessions } from "../../../tests/helpers/rows.fixture";
import { countStatements } from "../../../tests/helpers/statement-count.helper";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { sessionsRepository } from "./sessions.repository";

const db = useTestDatabase();

const GROUPED_AGGREGATE = /group by/i;
const MAX_AGGREGATE = /max\(/i;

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

	test("aggregates activity in one grouped statement instead of reading every session row", async () => {
		await seedUsers();
		const first = new Date("2026-01-02T03:04:05Z");
		const second = new Date("2026-01-03T03:04:05Z");
		await insertSessions(db.client(), [
			{ id: "s1", userId: "user-1", token: "token-1", updatedAt: first, expiresAt: liveExpiry() },
			{ id: "s2", userId: "user-1", token: "token-2", updatedAt: second, expiresAt: liveExpiry() },
			{ id: "s3", userId: "user-2", token: "token-3", updatedAt: first, expiresAt: liveExpiry() },
		]);

		const { result, statements } = await countStatements(db.sqlite(), () =>
			sessionsRepository.findActivitySummaryByUserIds(["user-1", "user-2"]),
		);

		expect(statements).toHaveLength(1);
		// One row per user: restoring the JS loop over every session row drops GROUP BY and MAX from the statement.
		expect(statements[0]).toMatch(GROUPED_AGGREGATE);
		expect(statements[0]).toMatch(MAX_AGGREGATE);
		expect(result.size).toBe(2);
		expect(result.get("user-1")).toEqual({ lastActiveAt: second, activeSessionCount: 2 });
		expect(result.get("user-2")).toEqual({ lastActiveAt: first, activeSessionCount: 1 });
	});

	test("classifies a session against its own account's policy window", async () => {
		await seedUsers();
		const now = new Date("2026-12-20T12:00:00.500Z");
		const created = new Date(now.getTime() - 3_600_000);
		const usedNinetyMinutesAgo = new Date(now.getTime() - 90 * 60_000);
		const expires = new Date(now.getTime() + 3_600_000);
		await insertSessions(db.client(), [
			{ id: "s1", userId: "user-1", token: "token-1", createdAt: created, updatedAt: usedNinetyMinutesAgo, expiresAt: expires },
			{ id: "s2", userId: "user-2", token: "token-2", createdAt: created, updatedAt: usedNinetyMinutesAgo, expiresAt: expires },
		]);
		// Same session age, different idle windows: one hour excludes it, two hours keep it.
		// Dropping the per-user branch (or reusing one user's policy for both) flips a count.
		const policyByUser = new Map([
			["user-1", { createdAfter: new Date(now.getTime() - 86_400_000), updatedAfter: new Date(now.getTime() - 60 * 60_000) }],
			["user-2", { createdAfter: new Date(now.getTime() - 86_400_000), updatedAfter: new Date(now.getTime() - 120 * 60_000) }],
		]);

		const summary = await sessionsRepository.findActivitySummaryByUserIds(["user-1", "user-2"], policyByUser, now);

		expect(summary.get("user-1")?.activeSessionCount).toBe(0);
		expect(summary.get("user-2")?.activeSessionCount).toBe(1);

		// Sub-second cutoff: s3 sits in the cutoff's own second (ceil excludes it, floor would include it), s4 is one second later.
		const cutoff = new Date("2026-12-20T11:59:00.500Z");
		await insertSessions(db.client(), [
			{ id: "s3", userId: "user-1", token: "token-3", createdAt: created, updatedAt: new Date("2026-12-20T11:59:00Z"), expiresAt: expires },
			{ id: "s4", userId: "user-1", token: "token-4", createdAt: created, updatedAt: new Date("2026-12-20T11:59:01Z"), expiresAt: expires },
		]);
		const boundary = await sessionsRepository.findActivitySummaryByUserIds(
			["user-1"],
			new Map([["user-1", { createdAfter: new Date(0), updatedAfter: cutoff }]]),
			now,
		);

		expect(boundary.get("user-1")?.activeSessionCount).toBe(1);
	});
});
