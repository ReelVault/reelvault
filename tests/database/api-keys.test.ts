import { describe, expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { apiKeys } from "@/integrations/drizzle-orm/schemas/auth/api-keys.schema";
import { users } from "@/integrations/drizzle-orm/schemas/auth/auth.schema";
import { apiKeysService } from "@/services/admin/access/api-keys.service";

import { insertVerifiedUser } from "../helpers/rows.fixture";
import { useTestDatabase } from "../helpers/test-database.helper";

const testDatabase = useTestDatabase();

const KEY_PREFIX_PATTERN = /^rv_/;

async function seedUser(id: string): Promise<void> {
	await insertVerifiedUser(testDatabase.client(), id, `Creator ${id}`);
}

describe("apiKeysService", () => {
	test("a created key is prefixed, authenticates to its creator, and is stored only as a hash", async () => {
		await seedUser("owner-1");
		const created = await apiKeysService.create({ name: "CI", scope: "read_only", creatorUserId: "owner-1" });

		expect(created.key).toMatch(KEY_PREFIX_PATTERN);
		expect(created.keyPrefix).toHaveLength(12);
		expect(created.key.startsWith(created.keyPrefix)).toBe(true);
		expect(await apiKeysService.authenticate(created.key)).toMatchObject({ scope: "read_only", user: { id: "owner-1" } });

		const stored = await testDatabase.client().select().from(apiKeys);
		expect(JSON.stringify(stored)).not.toContain(created.key);
	});

	test("a key that was never issued fails authentication", async () => {
		expect(await apiKeysService.authenticate("rv_not-a-real-key-value")).toBeUndefined();
	});

	test("a revoked key stops authenticating at once, and revoking it again reports not found", async () => {
		await seedUser("owner-2");
		const created = await apiKeysService.create({ name: "temp", scope: "full", creatorUserId: "owner-2" });
		expect(await apiKeysService.authenticate(created.key)).toMatchObject({ scope: "full", user: { id: "owner-2" } });

		await apiKeysService.revoke(created.id);

		expect(await apiKeysService.authenticate(created.key)).toBeUndefined();
		await expect(apiKeysService.revoke(created.id)).rejects.toMatchObject({ code: "api_key.not_found" });
	});

	test("a key past its expiry fails authentication", async () => {
		await seedUser("owner-3");
		const created = await apiKeysService.create({ name: "stale", scope: "full", expiresAtDays: 1, creatorUserId: "owner-3" });
		await testDatabase
			.client()
			.update(apiKeys)
			.set({ expiresAt: new Date(Date.now() - 86_400_000) })
			.where(eq(apiKeys.id, created.id));

		expect(await apiKeysService.authenticate(created.key)).toBeUndefined();
	});

	test("rotating a key replaces its secret: the old key stops at once, the new one authenticates, and name, scope and expiry are kept", async () => {
		await seedUser("owner-4");
		const created = await apiKeysService.create({ name: "Rotate me", scope: "full", expiresAtDays: 30, creatorUserId: "owner-4" });
		expect(await apiKeysService.authenticate(created.key)).toMatchObject({ scope: "full", user: { id: "owner-4" } });
		const expiryBefore = (await apiKeysService.list()).find((key) => key.id === created.id)?.expiresAt ?? null;

		const rotated = await apiKeysService.rotate(created.id);

		expect(rotated.key).not.toBe(created.key);
		expect(rotated).toMatchObject({ id: created.id, name: "Rotate me", scope: "full", lastUsedAt: null });
		expect(rotated.keyPrefix).toHaveLength(12);
		expect(rotated.key.startsWith(rotated.keyPrefix)).toBe(true);
		expect(rotated.expiresAt).toBe(expiryBefore);
		expect(await apiKeysService.authenticate(created.key)).toBeUndefined();
		expect((await apiKeysService.authenticate(rotated.key))?.user.id).toBe("owner-4");

		const stored = await testDatabase.client().select().from(apiKeys);
		expect(stored).toHaveLength(1);
		expect(JSON.stringify(stored)).not.toContain(rotated.key);
	});

	test("renaming a key trims the name, sets or clears its expiry, and the list names the creator", async () => {
		await seedUser("owner-5");
		const created = await apiKeysService.create({ name: "Old name", scope: "read_only", creatorUserId: "owner-5" });

		const renamed = await apiKeysService.update(created.id, { name: "  New name  ", expiresAtDays: 7 });
		expect(renamed).toMatchObject({ name: "New name", createdByName: "Creator owner-5" });
		expect(renamed.expiresAt).not.toBeNull();

		const cleared = await apiKeysService.update(created.id, { expiresAtDays: null });
		expect(cleared).toMatchObject({ name: "New name", expiresAt: null });

		const listed = await apiKeysService.list();
		expect(listed.find((item) => item.id === created.id)?.createdByName).toBe("Creator owner-5");
	});

	test("updating a key refuses a blank name", async () => {
		await seedUser("owner-6");
		const created = await apiKeysService.create({ name: "Guard", scope: "read_only", creatorUserId: "owner-6" });

		await expect(apiKeysService.update(created.id, { name: "   " })).rejects.toMatchObject({ code: "api_key.name_required" });
	});

	test.each([0, 3651])("updating a key refuses an expiry of %i days", async (expiresAtDays) => {
		await seedUser("owner-7");
		const created = await apiKeysService.create({ name: "Bounds", scope: "read_only", creatorUserId: "owner-7" });

		await expect(apiKeysService.update(created.id, { expiresAtDays })).rejects.toMatchObject({ code: "api_key.expiry_invalid" });
	});

	test("rotating or updating an unknown key reports api_key.not_found", async () => {
		await expect(apiKeysService.rotate("missing")).rejects.toMatchObject({ code: "api_key.not_found" });
		await expect(apiKeysService.update("missing", { name: "x" })).rejects.toMatchObject({ code: "api_key.not_found" });
	});
});

describe("apiKeysService authenticated principal", () => {
	test("authenticate carries the owner's full record: ban state, role and session policy ride the joined row", async () => {
		await seedUser("owner-8");
		const fixed = new Date("2026-01-15T08:30:00.000Z");
		const banExpires = new Date("2027-01-15T08:30:00.000Z");
		await testDatabase
			.client()
			.update(users)
			.set({
				role: "admin",
				image: "https://example.test/avatar.png",
				banned: true,
				banReason: "Repeated abuse",
				banExpires,
				twoFactorEnabled: true,
				sessionLifetimeSeconds: 3_600,
				sessionIdleSeconds: 600,
				createdAt: fixed,
				updatedAt: fixed,
			})
			.where(eq(users.id, "owner-8"));
		const created = await apiKeysService.create({ name: "Full record", scope: "full", creatorUserId: "owner-8" });

		const principal = await apiKeysService.authenticate(created.key);

		expect(principal?.user).toEqual({
			id: "owner-8",
			createdAt: fixed.toISOString(),
			updatedAt: fixed.toISOString(),
			name: "Creator owner-8",
			email: "owner-8@example.com",
			emailVerified: true,
			image: "https://example.test/avatar.png",
			role: "admin",
			banned: true,
			banReason: "Repeated abuse",
			banExpires: banExpires.toISOString(),
			twoFactorEnabled: true,
			sessionLifetimeSeconds: 3_600,
			sessionIdleSeconds: 600,
		});
	});
});
