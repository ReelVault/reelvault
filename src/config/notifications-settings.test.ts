import { expect, test } from "bun:test";
import { SYSTEM_SETTINGS } from "./system-settings.definitions";

test("coalesce quiet window defaults to the former five-minute literal", () => {
	expect(SYSTEM_SETTINGS["notifications.coalesceQuietWindowMs"].default).toBe(300_000);
	expect(SYSTEM_SETTINGS["notifications.coalesceQuietWindowMs"].unit).toBe("ms");
});

test("coalesce quiet window stays between half a minute and an hour", () => {
	expect(SYSTEM_SETTINGS["notifications.coalesceQuietWindowMs"].validate("29999")).toBeNull();
	expect(SYSTEM_SETTINGS["notifications.coalesceQuietWindowMs"].validate("30000")).toBe(30_000);
	expect(SYSTEM_SETTINGS["notifications.coalesceQuietWindowMs"].validate("3600000")).toBe(3_600_000);
	expect(SYSTEM_SETTINGS["notifications.coalesceQuietWindowMs"].validate("3600001")).toBeNull();
});
