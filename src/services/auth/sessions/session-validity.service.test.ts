import { expect, test } from "bun:test";
import { insertSessions, insertUsers } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { findUnusableAuthSessionIds } from "./session-validity.service";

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

	expect(await findUnusableAuthSessionIds(["session-live", "session-expired", "session-idle", "session-missing"], NOW)).toEqual(
		new Set(["session-expired", "session-idle", "session-missing"]),
	);
});
