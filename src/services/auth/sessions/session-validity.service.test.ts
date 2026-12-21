import { expect, test } from "bun:test";

import { insertSessions, insertUsers } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { findAuthSessionValidity } from "./session-validity.service";

const db = useTestDatabase();
const NOW = new Date("2026-06-01T12:00:00.000Z");

test("accepts a live session and reports expired, missing and policy-expired sessions as unusable", async () => {
	await insertUsers(db.client(), [
		{ id: "user-live", name: "Live", email: "live@example.com", emailVerified: true },
		{
			id: "user-idle",
			name: "Idle",
			email: "idle@example.com",
			emailVerified: true,
			sessionIdleSeconds: 600,
			sessionLifetimeSeconds: 3_600,
		},
	]);
	await insertSessions(db.client(), [
		{
			id: "session-live",
			userId: "user-live",
			token: "token-live",
			createdAt: new Date("2026-06-01T11:00:00.000Z"),
			updatedAt: new Date("2026-06-01T11:59:00.000Z"),
			expiresAt: new Date("2026-06-02T12:00:00.000Z"),
		},
		{
			id: "session-expired",
			userId: "user-live",
			token: "token-expired",
			createdAt: new Date("2026-05-31T12:00:00.000Z"),
			updatedAt: new Date("2026-05-31T12:00:00.000Z"),
			expiresAt: new Date("2026-06-01T11:59:59.000Z"),
		},
		{
			id: "session-idle",
			userId: "user-idle",
			token: "token-idle",
			createdAt: new Date("2026-06-01T11:30:00.000Z"),
			updatedAt: new Date("2026-06-01T11:45:00.000Z"),
			expiresAt: new Date("2026-06-02T12:00:00.000Z"),
		},
	]);

	const validity = await findAuthSessionValidity(["session-live", "session-expired", "session-idle", "session-missing"], NOW);

	expect(validity.unusable).toEqual(new Set(["session-expired", "session-idle", "session-missing"]));
	// The one usable row is bounded by its stored expiry (no account policy applies to user-live).
	expect(validity.nextCheckAt).toBe(new Date("2026-06-02T12:00:00.000Z").getTime());
});

test("reports the earliest moment any usable session can flip, and at that moment the session is unusable", async () => {
	await insertUsers(db.client(), [{ id: "user-1", name: "Viewer", email: "viewer@example.com", emailVerified: true }]);
	await insertSessions(db.client(), [
		{
			id: "session-soon",
			userId: "user-1",
			token: "token-soon",
			createdAt: new Date("2026-06-01T11:00:00.000Z"),
			updatedAt: new Date("2026-06-01T11:59:00.000Z"),
			expiresAt: new Date("2026-06-01T12:00:30.000Z"),
		},
		{
			id: "session-later",
			userId: "user-1",
			token: "token-later",
			createdAt: new Date("2026-06-01T11:00:00.000Z"),
			updatedAt: new Date("2026-06-01T11:59:00.000Z"),
			expiresAt: new Date("2026-06-01T13:00:00.000Z"),
		},
	]);

	const validity = await findAuthSessionValidity(["session-soon", "session-later"], NOW);
	expect(validity.unusable).toEqual(new Set());
	expect(validity.nextCheckAt).toBe(new Date("2026-06-01T12:00:30.000Z").getTime());

	const nextCheckAt = validity.nextCheckAt;
	if (nextCheckAt === null) throw new Error("a usable session must report its next check");

	// Expiry is strict (`expiresAt <= now`): checking exactly at the tracked moment catches it.
	const atTrackedMoment = await findAuthSessionValidity(["session-soon", "session-later"], new Date(nextCheckAt));
	expect(atTrackedMoment.unusable).toEqual(new Set(["session-soon"]));
});

test("tracks the account idle policy before the stored expiry", async () => {
	await insertUsers(db.client(), [
		{
			id: "user-idle",
			name: "Idle",
			email: "idle@example.com",
			emailVerified: true,
			sessionIdleSeconds: 600,
			sessionLifetimeSeconds: 86_400,
		},
	]);
	await insertSessions(db.client(), [
		{
			id: "session-idle",
			userId: "user-idle",
			token: "token-idle",
			createdAt: new Date("2026-06-01T11:00:00.000Z"),
			updatedAt: new Date("2026-06-01T11:50:10.000Z"),
			expiresAt: new Date("2026-06-02T12:00:00.000Z"),
		},
	]);

	const validity = await findAuthSessionValidity(["session-idle"], NOW);
	expect(validity.unusable).toEqual(new Set());
	// Idle end = updatedAt + 600 s, ten seconds after NOW - earlier than the stored expiry.
	expect(validity.nextCheckAt).toBe(NOW.getTime() + 10_000);

	// The policy cutoff is inclusive, so at exactly the tracked moment the row is
	// still valid; the flip is pinned one millisecond later.
	const afterTrackedMoment = await findAuthSessionValidity(["session-idle"], new Date(NOW.getTime() + 10_001));
	expect(afterTrackedMoment.unusable).toEqual(new Set(["session-idle"]));
});
