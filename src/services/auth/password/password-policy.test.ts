import { describe, expect, test } from "bun:test";

import { assertPasswordPolicy, isCommonPassword } from "./password-policy";

describe("password policy", () => {
	test.each(["password", "PASSWORD123", "p@ssw0rd", "12345678", "qwerty123", "changeme"])("refuses the common password %s", (password) => {
		expect(() => assertPasswordPolicy(password)).toThrow(expect.objectContaining({ category: "validation", code: "auth.weak_password" }));
	});

	test("accepts a long non-common passphrase", () => {
		expect(assertPasswordPolicy("correct-horse-battery-staple")).toBe(true);
		expect(isCommonPassword("correct-horse-battery-staple")).toBe(false);
	});

	test("refuses a password outside the 8-128 character bounds", () => {
		expect(() => assertPasswordPolicy("short")).toThrow(expect.objectContaining({ code: "auth.weak_password" }));
		expect(() => assertPasswordPolicy("x".repeat(129))).toThrow(expect.objectContaining({ code: "auth.weak_password" }));
	});
});
