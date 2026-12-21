import { describe, expect, test } from "bun:test";

import { password } from "bun";

import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { verifyProfilePin } from "./crypto.utils";
import { ACCOUNT_PASSWORD_HASH_PARAMS, hashAccountPassword, passwordHashNeedsRehash, verifyAccountPassword } from "./password-hash.utils";

/** Better Auth's previous scrypt output for "legacy-password" with a fixed 16-byte salt, computed outside the module. */
const LEGACY_HASH =
	"00112233445566778899aabbccddeeff:c3b39f3eda79a45635ff935ee89c8c242531c4d6c6b5fe6bc27a369e3e1e16527bc69395cf710c41dcab0029263692fd327e358e9dc6bcdc7367f97f93ca44a0";
/** The same format at the previous parameters, wrapped in the versioned format. */
const OLD_VERSIONED_HASH =
	"$scrypt$v=1$N=16384,r=16,p=1,dkLen=64$00112233445566778899aabbccddeeff$c3b39f3eda79a45635ff935ee89c8c242531c4d6c6b5fe6bc27a369e3e1e16527bc69395cf710c41dcab0029263692fd327e358e9dc6bcdc7367f97f93ca44a0";

describe("account password hashing", () => {
	test("hashes with the versioned scrypt format at the OWASP 128 MiB parameters", async () => {
		const hash = await hashAccountPassword("correct horse battery staple");

		expect(hash.startsWith(`$scrypt$v=1$N=${ACCOUNT_PASSWORD_HASH_PARAMS.N},r=8,p=1,dkLen=64$`)).toBe(true);
		expect(ACCOUNT_PASSWORD_HASH_PARAMS).toEqual({ N: 131_072, r: 8, p: 1, dkLen: 64 });
		expect(await verifyAccountPassword({ hash, password: "correct horse battery staple" })).toBe(true);
		expect(await verifyAccountPassword({ hash, password: "wrong password" })).toBe(false);
	});

	test("verifies a legacy salt:key hash and marks it for rehash", async () => {
		expect(await verifyAccountPassword({ hash: LEGACY_HASH, password: "legacy-password" })).toBe(true);
		expect(await verifyAccountPassword({ hash: LEGACY_HASH, password: "other-password" })).toBe(false);
		expect(passwordHashNeedsRehash(LEGACY_HASH)).toBe(true);
	});

	test("marks a versioned hash with older parameters for rehash and keeps the current parameters", async () => {
		expect(passwordHashNeedsRehash(OLD_VERSIONED_HASH)).toBe(true);
		expect(await verifyAccountPassword({ hash: OLD_VERSIONED_HASH, password: "legacy-password" })).toBe(true);

		const current = await hashAccountPassword("current-password");
		expect(passwordHashNeedsRehash(current)).toBe(false);
	});

	test("queues a PIN verification behind two in-flight account password hashes", async () => {
		let pinRan = false;
		const verify = stubMethod(password, "verify", () => {
			pinRan = true;

			return Promise.resolve(true);
		});
		try {
			const first = hashAccountPassword("shared-slot-password");
			const second = hashAccountPassword("shared-slot-password");
			const pin = verifyProfilePin("$argon2id$stored-hash", "1234");

			// Both crypto slots are held by the hashes, so the PIN cannot start yet.
			expect(pinRan).toBe(false);

			const [firstHash, secondHash] = await Promise.all([first, second]);
			expect(firstHash.startsWith("$scrypt$v=1$")).toBe(true);
			expect(secondHash.startsWith("$scrypt$v=1$")).toBe(true);
			await pin;
			expect(pinRan).toBe(true);
		} finally {
			verify.restore();
		}
	});

	test("refuses a malformed hash instead of accepting it", async () => {
		await expect(verifyAccountPassword({ hash: "not-a-hash", password: "anything" })).rejects.toThrow("Invalid password hash");
		await expect(verifyAccountPassword({ hash: "$scrypt$v=1$N=1,r=8,p=1,dkLen=64$00$00", password: "x" })).rejects.toThrow(
			"Invalid password hash",
		);
	});
});
