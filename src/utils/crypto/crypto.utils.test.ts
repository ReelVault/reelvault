import { describe, expect, test } from "bun:test";

import { password } from "bun";

import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import {
	assertChecksumMatches,
	hashProfilePin,
	secretFingerprint,
	secureRandomInt,
	verifyProfilePin,
	withCryptoSlot,
} from "./crypto.utils";

describe("profile pin utils", () => {
	test("hashes a pin with argon2id and verifies it", async () => {
		const hash = await hashProfilePin("1234");
		expect(hash?.startsWith("$argon2id$")).toBe(true);
		expect(await verifyProfilePin(hash ?? "", "1234")).toBe(true);
		expect(await verifyProfilePin(hash ?? "", "9999")).toBe(false);
	});

	test("returns undefined for absent pins", async () => {
		expect(await hashProfilePin(undefined)).toBeUndefined();
		expect(await hashProfilePin("")).toBeUndefined();
		expect(await hashProfilePin(null)).toBeUndefined();
	});

	test("verifies legacy plaintext pins", async () => {
		expect(await verifyProfilePin("1234", "1234")).toBe(true);
		expect(await verifyProfilePin("1234", "9999")).toBe(false);
	});

	test("treats a legacy pin that starts with a dollar sign as plaintext, not as a broken hash", async () => {
		expect(await verifyProfilePin("$ab1", "$ab1")).toBe(true);
		expect(await verifyProfilePin("$ab1", "$ab2")).toBe(false);
	});

	test("caps concurrent argon2 verifications so a request flood cannot allocate unbounded memory", async () => {
		let active = 0;
		let peak = 0;
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const verify = stubMethod(password, "verify", async () => {
			active++;
			peak = Math.max(peak, active);
			await gate;
			active--;

			return true;
		});
		try {
			const pending = Array.from({ length: 5 }, () => verifyProfilePin("$argon2id$stored", "1234"));
			await Promise.resolve();
			await Promise.resolve();
			expect(peak).toBe(2);
			release();
			expect(await Promise.all(pending)).toEqual([true, true, true, true, true]);
			expect(peak).toBe(2);
		} finally {
			verify.restore();
		}
	});

	test("releases a crypto slot when the work rejects", async () => {
		await expect(withCryptoSlot(() => Promise.reject(new Error("first")))).rejects.toThrow("first");
		await expect(withCryptoSlot(() => Promise.reject(new Error("second")))).rejects.toThrow("second");

		// Both slots must be free again, or this third job never settles.
		await expect(withCryptoSlot(() => Promise.resolve("ran"))).resolves.toBe("ran");
	});

	test("reports a malformed stored hash as an internal failure instead of a wrong PIN", async () => {
		await expect(verifyProfilePin("$argon2id$not-a-real-hash", "$argon2id$not-a-real-hash")).rejects.toMatchObject({
			category: "internal",
			code: "internal",
		});
	});
});

describe("secureRandomInt", () => {
	test("stays within the inclusive range", () => {
		for (let index = 0; index < 1000; index++) {
			const value = secureRandomInt(100000, 999999);
			expect(value).toBeGreaterThanOrEqual(100000);
			expect(value).toBeLessThanOrEqual(999999);
			expect(Number.isInteger(value)).toBe(true);
		}
	});

	test("supports a single-value range", () => {
		expect(secureRandomInt(7, 7)).toBe(7);
	});

	test("rejects inverted and non-integer ranges with a RangeError", () => {
		expect(() => secureRandomInt(5, 1)).toThrow(RangeError);
		expect(() => secureRandomInt(1.5, 3)).toThrow(RangeError);
	});
});

describe("secretFingerprint", () => {
	test("tags a secret with a short HMAC that differs for another secret", () => {
		// HMAC-SHA256 of the domain label under each key, first 16 hex chars, computed outside the implementation.
		expect(secretFingerprint("test-secret")).toBe("6d89ae63f3c27200");
		expect(secretFingerprint("another-secret")).toBe("6381ec1d3eb1362a");
	});
});

describe("assertChecksumMatches", () => {
	const checksumFailure: Parameters<typeof assertChecksumMatches>[2] = {
		checksum: true,
		code: "update.checksum_mismatch",
		message: "Checksum mismatch",
	};

	test("throws a validation error carrying the failure code for a different digest or one of another length", () => {
		expect(() => assertChecksumMatches("aabb", "ccdd", checksumFailure)).toThrow(
			expect.objectContaining({ category: "validation", code: "update.checksum_mismatch" }),
		);
		expect(() => assertChecksumMatches("aabb", "aabbcc", checksumFailure)).toThrow(
			expect.objectContaining({ category: "validation", code: "update.checksum_mismatch" }),
		);
	});
});
