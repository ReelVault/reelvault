import { expect, test } from "bun:test";

import { normalizeAccountRole } from "./role.utils";

test.each([
	["admin", "admin"],
	["Admin", "user"],
	["user", "user"],
	["viewer", "user"],
	["", "user"],
	[undefined, "user"],
	[null, "user"],
] as const)("normalizes stored role %p to %s", (value, expected) => {
	expect(normalizeAccountRole(value)).toBe(expected);
});
