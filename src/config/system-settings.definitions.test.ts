import { describe, expect, test } from "bun:test";

import { serverConstants } from "@/config/server/server.constants";

import { SYSTEM_SETTINGS } from "./system-settings.definitions";

describe("SYSTEM_SETTINGS", () => {
	test("registers every definition under its own key", () => {
		const mismatches = Object.entries(SYSTEM_SETTINGS).filter(([key, definition]) => key !== definition.key);

		expect(mismatches).toEqual([]);
	});

	test("no stream constant shadows a system setting", () => {
		const shadowed = Object.keys(serverConstants.stream)
			.map((key) => `stream.${key}`)
			.filter((key) => Object.hasOwn(SYSTEM_SETTINGS, key));

		expect(shadowed).toEqual([]);
	});
});
