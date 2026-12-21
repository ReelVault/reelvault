import { describe, expect, test } from "bun:test";

import { symmetricEncrypt } from "better-auth/crypto";

import { env } from "@/config/env.config";
import { encryptSecret } from "@/utils/crypto/secret-crypto.utils";

import { countEncryptedBackupCodes, openBackupCodes, sealBackupCodes } from "./backup-codes.utils";

describe("countEncryptedBackupCodes", () => {
	test("counts the codes in a list sealed by this server", async () => {
		const sealed = await sealBackupCodes(JSON.stringify(["aaaaa-bbbbb", "ccccc-ddddd"]));

		expect(sealed.startsWith("v2.")).toBe(true);
		expect(sealed).not.toContain("aaaaa-bbbbb");
		await expect(countEncryptedBackupCodes(sealed)).resolves.toBe(2);
	});

	test("counts the codes in a list encrypted by the earlier better-auth default", async () => {
		const encrypted = await symmetricEncrypt({ key: env.BETTER_AUTH_SECRET, data: JSON.stringify(["aaaaa-bbbbb", "ccccc-ddddd"]) });

		await expect(countEncryptedBackupCodes(encrypted)).resolves.toBe(2);
	});

	test("returns null for a record it cannot read", async () => {
		await expect(countEncryptedBackupCodes("not-an-encrypted-record")).resolves.toBeNull();
	});

	test("returns null for a sealed list copied from another field's context", async () => {
		const elsewhere = encryptSecret(JSON.stringify(["aaaaa-bbbbb"]), env.BETTER_AUTH_SECRET, { context: "webhook-secret" });

		await expect(countEncryptedBackupCodes(elsewhere)).resolves.toBeNull();
	});
});

describe("the backup-code storage codec", () => {
	test("round-trips the JSON list through the domain-separated key", async () => {
		const codesJson = JSON.stringify(["aaaaa-bbbbb", "ccccc-ddddd"]);

		expect(await openBackupCodes(await sealBackupCodes(codesJson))).toBe(codesJson);
	});
});
