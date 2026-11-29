import { expect, test } from "bun:test";
import { SYSTEM_SETTINGS } from "./system-settings.definitions";

const definition = SYSTEM_SETTINGS["catalog.newContentWindowDays"];

test("new-content window defaults to 14 days in the system settings group", () => {
	expect(definition.default).toBe(14);
	expect(definition.group).toBe("system");
	expect(definition.unit).toBe("days");
});

test("new-content window accepts zero and whole days within a year", () => {
	expect(definition.validate("0")).toBe(0);
	expect(definition.validate("14")).toBe(14);
	expect(definition.validate("365")).toBe(365);
});

test("new-content window rejects negative, excessive and non-numeric days", () => {
	expect(definition.validate("-1")).toBeNull();
	expect(definition.validate("366")).toBeNull();
	expect(definition.validate("soon")).toBeNull();
});

test("a corrupt stored new-content window falls back to the default", () => {
	expect(definition.parse("366")).toBe(14);
});
