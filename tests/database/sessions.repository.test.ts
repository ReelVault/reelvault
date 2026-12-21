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

describe("sessionsRepository.findActivePageByUserId", () => {
	test("keeps only the sessions inside the account policy window", async () => {
		await seedUser("session-owner");
		const now = new Date();
		const expiresAt = new Date(now.getTime() + 3_600_000);
		const old = new Date(now.getTime() - 2 * 3_600_000);
		const row = (id: string, createdAt: Date, updatedAt: Date) => ({
			id,
			token: `${id}-token`,
			userId: "session-owner",
			createdAt,
			updatedAt,
			expiresAt,
		});
		await testDatabase
			.client()
			.insert(sessions)
			.values([row("fresh", now, now), row("too-old", old, now), row("idle", now, old)]);

		const page = await sessionsRepository.findActivePageByUserId("session-owner", undefined, {
			createdAfter: new Date(now.getTime() - 3_600_000),
			updatedAfter: new Date(now.getTime() - 3_600_000),
		});

		// Each condition is load-bearing: without the lifetime one `too-old` returns,
		// without the idle one `idle` does.
		expect(page.data.map((session) => session.id)).toEqual(["fresh"]);
		expect(page.total).toBe(1);
	});
});
