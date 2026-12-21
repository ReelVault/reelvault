import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";

import { eq } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { apiKeys } from "@/integrations/drizzle-orm/schemas/auth/api-keys.schema";
import { users } from "@/integrations/drizzle-orm/schemas/auth/auth.schema";
import { realtimeService } from "@/modules/realtime/realtime.service";
import { apiKeysService } from "@/services/admin/access/api-keys.service";
import { revokeUserSessions } from "@/services/auth/sessions/session-revocation.service";

import { prepareSecuritySuite, send } from "./security.helper";

/**
 * API keys act as their creator for every request, so their lifecycle has to follow the
 * creator's account: a blocked account loses its keys at once, revoked and rotated
 * secrets stop working immediately (the authentication cache is cleared on every change),
 * expired keys are refused, and read-only keys cannot write.
 */

prepareSecuritySuite();

const client = databaseFactory.getClient();

/** A refused key gets the same answer as an anonymous caller: 401 with the session-invalid code. */
const REFUSED = { status: 401, code: "auth.session_invalid" };

async function seedUser(role: "admin" | "user"): Promise<string> {
	const id = `key-owner-${crypto.randomUUID()}`;
	const now = new Date();
	await client.insert(users).values({
		id,
		name: id,
		email: `${id}@example.test`,
		emailVerified: true,
		role,
		banned: false,
		createdAt: now,
		updatedAt: now,
	});

	return id;
}

async function createKey(creatorUserId: string, scope: "full" | "read_only", expiresAtDays?: number): Promise<{ id: string; key: string }> {
	const created = await apiKeysService.create({ name: `key-${scope}`, scope, creatorUserId, expiresAtDays });

	return { id: created.id, key: created.key };
}

async function callAdminAudit(apiKey: string): Promise<Response> {
	return await send("GET", "/v1/admin/audit", { headers: { "x-api-key": apiKey } });
}

/** The status and error code a response carries, so each case asserts both against a literal. */
async function refusalOf(response: Response): Promise<{ status: number; code: unknown }> {
	const body = (await response.json()) as { code?: unknown };

	return { status: response.status, code: body.code };
}

beforeEach(async () => {
	await client.delete(apiKeys);
	await client.delete(users);
});

afterEach(() => {
	setSystemTime();
});

describe("API key lifecycle", () => {
	test("an administrator's full-scope key opens administrator routes", async () => {
		const adminId = await seedUser("admin");
		const { key } = await createKey(adminId, "full");

		const response = await callAdminAudit(key);

		expect(response.status).toBe(200);

		const users = await send("GET", "/v1/admin/users?limit=1", { headers: { "x-api-key": key } });

		expect(users.status).toBe(200);
	});

	test("a blocked account loses its API keys immediately", async () => {
		const adminId = await seedUser("admin");
		const { key } = await createKey(adminId, "full");
		await client.update(users).set({ banned: true, banReason: "test block", banExpires: null }).where(eq(users.id, adminId));

		expect(await refusalOf(await callAdminAudit(key))).toEqual(REFUSED);
	});

	test("a blocked account loses its API keys at once, even while the key's principal is cached", async () => {
		const adminId = await seedUser("admin");
		const { key } = await createKey(adminId, "full");
		// This request fills the authenticate cache with the unbanned owner.
		expect((await callAdminAudit(key)).status).toBe(200);

		// The production ban path stores the ban, then revokes the account's sessions —
		// which drops the cached API-key principal along with the session verifications.
		await client.update(users).set({ banned: true, banReason: "test block", banExpires: null }).where(eq(users.id, adminId));
		await revokeUserSessions([adminId]);

		expect(await refusalOf(await callAdminAudit(key))).toEqual(REFUSED);
	});

	test("a temporary block that has already expired does not lock the account out", async () => {
		const adminId = await seedUser("admin");
		const { key } = await createKey(adminId, "full");
		await client
			.update(users)
			.set({ banned: true, banReason: "expired block", banExpires: new Date(Date.now() - 60_000) })
			.where(eq(users.id, adminId));

		const response = await callAdminAudit(key);

		expect(response.status).toBe(200);
	});

	test("a revoked key stops working on the next request, not after the cache expires", async () => {
		const adminId = await seedUser("admin");
		const { id, key } = await createKey(adminId, "full");
		expect((await callAdminAudit(key)).status).toBe(200);

		await apiKeysService.revoke(id);

		expect(await refusalOf(await callAdminAudit(key))).toEqual(REFUSED);
	});

	test("a rotated key's old secret is refused at once and the new secret authenticates", async () => {
		const adminId = await seedUser("admin");
		const { id, key: oldKey } = await createKey(adminId, "full");
		expect((await callAdminAudit(oldKey)).status).toBe(200);

		const rotated = await apiKeysService.rotate(id);

		expect(await refusalOf(await callAdminAudit(oldKey))).toEqual(REFUSED);
		expect((await callAdminAudit(rotated.key)).status).toBe(200);
	});

	test("an expired key is refused even though it still exists", async () => {
		const adminId = await seedUser("admin");
		const { id, key } = await createKey(adminId, "full", 1);
		await client
			.update(apiKeys)
			.set({ expiresAt: new Date(Date.now() - 60_000) })
			.where(eq(apiKeys.id, id));

		expect(await refusalOf(await callAdminAudit(key))).toEqual(REFUSED);
	});

	test("a key that expires while its principal is cached is refused at once", async () => {
		const adminId = await seedUser("admin");
		const { id, key } = await createKey(adminId, "full");
		await client
			.update(apiKeys)
			.set({ expiresAt: new Date(Date.now() + 2_000) })
			.where(eq(apiKeys.id, id));
		expect((await callAdminAudit(key)).status).toBe(200);

		// The principal stays cached for 5 s. The clock moves past the key's expiry but stays inside that lifetime.
		setSystemTime(new Date(Date.now() + 3_000));

		expect(await refusalOf(await callAdminAudit(key))).toEqual(REFUSED);
	});

	test("a key with a malformed or unknown secret is refused", async () => {
		// An administrator exists, so a refusal can only come from the key itself.
		await seedUser("admin");

		for (const bogus of ["rv_", "rv_0000000000000000000000000000000000000000", "not-a-key", "rv_ spaced value"]) {
			expect(await refusalOf(await callAdminAudit(bogus))).toEqual(REFUSED);
		}
	});
});

describe("API key read-only scope", () => {
	test("a read-only key cannot write, even on a route the administrator may use", async () => {
		const adminId = await seedUser("admin");
		const { key } = await createKey(adminId, "read_only");

		const response = await send("POST", "/v1/admin/api-keys", { headers: { "x-api-key": key }, body: { name: "escalate", scope: "full" } });

		expect(response.status).toBe(403);
		expect(await response.json()).toMatchObject({ code: "api_key.read_only" });
	});

	test("a read-only administrator key is refused on the user list", async () => {
		const adminId = await seedUser("admin");
		const { key } = await createKey(adminId, "read_only");

		const response = await send("GET", "/v1/admin/users?limit=1", { headers: { "x-api-key": key } });

		expect(await refusalOf(response)).toEqual({ status: 403, code: "api_key.read_only" });
	});

	test("a read-only administrator key is refused on the system settings", async () => {
		const adminId = await seedUser("admin");
		const { key } = await createKey(adminId, "read_only");

		const response = await send("GET", "/v1/admin/settings", { headers: { "x-api-key": key } });

		expect(await refusalOf(response)).toEqual({ status: 403, code: "api_key.read_only" });
	});

	test("a read-only administrator key is refused on the database backup list", async () => {
		const adminId = await seedUser("admin");
		const { key } = await createKey(adminId, "read_only");

		const response = await send("GET", "/v1/admin/database/backups", { headers: { "x-api-key": key } });

		expect(await refusalOf(response)).toEqual({ status: 403, code: "api_key.read_only" });
	});

	test("a read-only administrator key still reads the catalog", async () => {
		const adminId = await seedUser("admin");
		const { key } = await createKey(adminId, "read_only");

		const response = await send("GET", "/v1/metadata", { headers: { "x-api-key": key } });

		expect(response.status).toBe(200);
	});
});

describe("API key sockets", () => {
	test("revoking or rotating a key closes the sockets it opened", async () => {
		const adminId = await seedUser("admin");
		const revoked = await createKey(adminId, "full");
		const rotated = await createKey(adminId, "full");
		const closed: string[] = [];
		for (const [connectionId, apiKeyId] of [
			["socket-revoked", revoked.id],
			["socket-rotated", rotated.id],
		] as const) {
			realtimeService.register({
				connectionId,
				userId: adminId,
				apiKeyId,
				socket: {
					send: () => 1,
					close: () => {
						closed.push(connectionId);
					},
				},
			});
		}

		await apiKeysService.revoke(revoked.id);
		await apiKeysService.rotate(rotated.id);

		expect(closed.toSorted()).toEqual(["socket-revoked", "socket-rotated"]);
		realtimeService.unregister("socket-revoked");
		realtimeService.unregister("socket-rotated");
	});
});

describe("API key administration", () => {
	test("an administrator's API key can delete another account", async () => {
		const adminId = await seedUser("admin");
		const targetId = await seedUser("user");
		const { key } = await createKey(adminId, "full");

		const response = await send("DELETE", `/v1/admin/users/${targetId}`, { headers: { "x-api-key": key } });

		expect(response.status).toBe(204);
		expect(await client.select({ id: users.id }).from(users).where(eq(users.id, targetId))).toEqual([]);
	});
});
