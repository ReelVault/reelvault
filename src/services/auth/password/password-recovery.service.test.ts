import { describe, expect, test } from "bun:test";

import { apiKeysService } from "@/services/admin/access/api-keys.service";
import { verifyAccountPassword } from "@/utils/crypto/password-hash.utils";

import {
	insertAccounts,
	insertSessions,
	insertTwoFactors,
	insertUsers,
	selectAccounts,
	selectAdminAuditLogs,
	selectSessions,
	selectTwoFactors,
	selectUsers,
} from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../../tests/helpers/wait.helper";
import { passwordRecoveryService } from "./password-recovery.service";

// Rows live in the migrated test database. The password is hashed by the real better-auth hasher.
const db = useTestDatabase();

async function seedAlice(options: { passwordLogin: boolean; twoFactor: boolean }): Promise<void> {
	const client = db.client();
	await insertUsers(client, {
		id: "u1",
		name: "Alice",
		email: "alice@example.com",
		emailVerified: true,
		twoFactorEnabled: options.twoFactor,
	});
	if (options.passwordLogin) {
		await insertAccounts(client, {
			id: "acc-1",
			accountId: "u1",
			providerId: "credential",
			userId: "u1",
			password: "old-hash",
		});
	}
	if (options.twoFactor) {
		await insertTwoFactors(client, { id: "tf-1", userId: "u1", secret: "secret", backupCodes: "[]" });
	}
	await insertSessions(client, {
		id: "s-1",
		userId: "u1",
		token: "token-1",
		expiresAt: new Date(Date.now() + 60_000),
	});
}

async function storedPassword(): Promise<string | null | undefined> {
	const account = (await selectAccounts(db.client())).find((row) => row.userId === "u1");

	return account?.password;
}

async function sessionCount(): Promise<number> {
	return (await selectSessions(db.client())).filter((row) => row.userId === "u1").length;
}

describe("passwordRecoveryService.resetPassword", () => {
	test("stores a new hash, revokes every session and leaves two-factor alone by default", async () => {
		await seedAlice({ passwordLogin: true, twoFactor: true });

		const result = await passwordRecoveryService.resetPassword({ email: " alice@example.com ", newPassword: "a-new-password" });

		expect(result).toEqual({ userId: "u1", email: "alice@example.com" });
		const stored = await storedPassword();
		expect(stored?.startsWith("$scrypt$v=1$N=131072,r=8,p=1,dkLen=64$")).toBe(true);
		expect(await verifyAccountPassword({ hash: stored ?? "", password: "a-new-password" })).toBe(true);
		expect(await sessionCount()).toBe(0);
		expect(await selectTwoFactors(db.client())).toHaveLength(1);
	});

	test("ends the integration keys of the account together with its sessions", async () => {
		await seedAlice({ passwordLogin: true, twoFactor: false });
		const created = await apiKeysService.create({ name: "ci", scope: "full", creatorUserId: "u1" });
		expect((await apiKeysService.authenticate(created.key))?.id).toBe(created.id);

		await passwordRecoveryService.resetPassword({ email: "alice@example.com", newPassword: "a-new-password" });

		expect(await apiKeysService.authenticate(created.key)).toBeUndefined();
	});

	test("turns two-factor off when asked, for an operator who lost the authenticator", async () => {
		await seedAlice({ passwordLogin: true, twoFactor: true });

		await passwordRecoveryService.resetPassword({ email: "alice@example.com", newPassword: "a-new-password", disableTwoFactor: true });

		expect(await selectTwoFactors(db.client())).toEqual([]);
		const [user] = await selectUsers(db.client());
		expect(user?.twoFactorEnabled).toBe(false);
	});

	test("carries the caller's audit context onto the revocation event", async () => {
		await seedAlice({ passwordLogin: true, twoFactor: false });
		await insertUsers(db.client(), {
			id: "operator-1",
			name: "Operator",
			email: "operator@example.com",
			emailVerified: true,
			role: "admin",
		});
		const headers = new Headers({
			"x-reelvault-client-ip": "198.51.100.10",
			"x-request-id": "req-password-recovery",
			"user-agent": "cli-test",
		});

		await passwordRecoveryService.resetPassword(
			{ email: "alice@example.com", newPassword: "a-new-password" },
			{ actorUserId: "operator-1", headers },
		);

		await waitFor(async () => (await selectAdminAuditLogs(db.client())).length === 1);
		const rows = await selectAdminAuditLogs(db.client());
		expect(rows).toMatchObject([
			{
				resourceType: "auth.session_revocation",
				resourceId: "u1",
				actorUserId: "operator-1",
				requestId: "req-password-recovery",
				ipAddress: "198.51.100.10",
				userAgent: "cli-test",
			},
		]);
		expect(JSON.parse(rows[0]?.afterJson ?? "{}")).toEqual({
			outcome: "revoked",
			reason: "all_sessions",
			sessionCount: 1,
		});
		expect(JSON.stringify(rows)).not.toContain("a-new-password");
	});

	test("refuses an account without a password login and changes nothing", async () => {
		await seedAlice({ passwordLogin: false, twoFactor: false });

		await expect(
			passwordRecoveryService.resetPassword({ email: "alice@example.com", newPassword: "a-new-password" }),
		).rejects.toMatchObject({
			code: "auth.no_password_login",
		});
		expect(await sessionCount()).toBe(1);
	});

	test("refuses a password outside the length bounds before touching the account", async () => {
		await seedAlice({ passwordLogin: true, twoFactor: false });

		await expect(passwordRecoveryService.resetPassword({ email: "alice@example.com", newPassword: "short" })).rejects.toMatchObject({
			code: "auth.weak_password",
		});
		expect(await storedPassword()).toBe("old-hash");
		expect(await sessionCount()).toBe(1);
	});

	test("refuses a common password before touching the account", async () => {
		await seedAlice({ passwordLogin: true, twoFactor: false });

		await expect(passwordRecoveryService.resetPassword({ email: "alice@example.com", newPassword: "password123" })).rejects.toMatchObject({
			category: "validation",
			code: "auth.weak_password",
		});
		expect(await storedPassword()).toBe("old-hash");
		expect(await sessionCount()).toBe(1);
	});
});
