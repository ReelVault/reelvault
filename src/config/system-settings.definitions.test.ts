import { describe, expect, test } from "bun:test";
import { SYSTEM_SETTINGS } from "./system-settings.definitions";

describe("SYSTEM_SETTINGS", () => {
	test("registers every definition under its own key", () => {
		const mismatches = Object.entries(SYSTEM_SETTINGS).filter(([key, definition]) => key !== definition.key);

		expect(mismatches).toEqual([]);
	});
});
