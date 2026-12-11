import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { sessions } from "@/integrations/drizzle-orm/schemas/auth/auth.schema";
import { sessionsRepository } from "@/repositories/auth/sessions.repository";
import { insertVerifiedUser } from "../helpers/rows.fixture";
import { useTestDatabase } from "../helpers/test-database.helper";

const testDatabase = useTestDatabase();

async function seedUser(id: string): Promise<void> {
	await insertVerifiedUser(testDatabase.client(), id, `User ${id}`);
}

describe("sessionsRepository.deleteExpired", () => {
	test("removes only the sessions whose expiry is before the cutoff", async () => {
		await seedUser("session-owner");
		const now = new Date("2026-01-01T00:00:00.000Z");
		const longAgo = new Date("2025-12-01T00:00:00.000Z");
		const later = new Date("2026-02-01T00:00:00.000Z");
		await testDatabase
			.client()
			.insert(sessions)
			.values([
				{ id: "expired", token: "expired-token", userId: "session-owner", expiresAt: longAgo, createdAt: longAgo, updatedAt: longAgo },
				{ id: "active", token: "active-token", userId: "session-owner", expiresAt: later, createdAt: now, updatedAt: now },
			]);

		expect(await sessionsRepository.deleteExpired(now)).toBe(1);

		const remaining = await testDatabase.client().select({ id: sessions.id }).from(sessions).where(eq(sessions.userId, "session-owner"));
		expect(remaining).toEqual([{ id: "active" }]);
	});

	test("removes expired sessions across several batches and keeps the unexpired ones", async () => {
		await seedUser("session-owner");
		const now = new Date("2026-01-01T00:00:00.000Z");
		const later = new Date("2026-02-01T00:00:00.000Z");
		const expiredCount = 1_250;
		const rows = Array.from({ length: expiredCount }, (_, index) => {
			const expiresAt = new Date(now.getTime() - (index + 1) * 60_000);

			return {
				id: `expired-${index}`,
				token: `expired-token-${index}`,
				userId: "session-owner",
				expiresAt,
				createdAt: expiresAt,
				updatedAt: expiresAt,
			};
		});
		await testDatabase.client().insert(sessions).values(rows);
		await testDatabase
			.client()
			.insert(sessions)
			.values({ id: "active", token: "active-token", userId: "session-owner", expiresAt: later, createdAt: now, updatedAt: now });

		expect(await sessionsRepository.deleteExpired(now)).toBe(expiredCount);

		const remaining = await testDatabase.client().select({ id: sessions.id }).from(sessions).where(eq(sessions.userId, "session-owner"));
		expect(remaining).toEqual([{ id: "active" }]);
	});
});
