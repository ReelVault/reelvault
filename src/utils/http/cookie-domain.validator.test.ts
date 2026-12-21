import { describe, expect, test } from "bun:test";

import { cookieDomainIssue, isValidCookieDomain } from "./cookie-domain.validator";

describe("cookie domain validation", () => {
	test("accepts a hostname with an optional leading dot", () => {
		expect(isValidCookieDomain(".rv.lan")).toBe(true);
		expect(isValidCookieDomain("override.example")).toBe(true);
		expect(cookieDomainIssue(undefined)).toBeNull();
		expect(cookieDomainIssue(".rv.lan")).toBeNull();
	});

	test.each([".rv.lan; Path=/", ".rv.lan\r\nX-Evil: 1", "https://rv.lan", ".rv.lan:3030", "rv lan", "..rv.lan", ".rv.lan.", ""])(
		"refuses the malformed cookie domain %p",
		(value) => {
			expect(isValidCookieDomain(value)).toBe(false);
			if (value.length > 0) expect(cookieDomainIssue(value)).toContain("cookie domain");
		},
	);
});
