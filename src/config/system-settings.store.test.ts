import { afterEach, describe, expect, test } from "bun:test";

import { serializeSettingValue, systemSettingsStore } from "./system-settings.store";

describe("SystemSettingsStore", () => {
	// The store is process-wide, so every test starts from the defaults.
	afterEach(() => {
		systemSettingsStore.clearRuntimeValues();
	});

	test("returns defaults for untouched settings", () => {
		expect(systemSettingsStore.get("system.resources.cpuProfile")).toBe("balanced");
		expect(systemSettingsStore.hasCustom("system.resources.cpuProfile")).toBe(false);
	});

	test("getWithMeta reports whether the value is a runtime override", () => {
		systemSettingsStore.setRuntimeValue("system.resources.cpuProfile", "performance");
		expect(systemSettingsStore.getWithMeta("system.resources.cpuProfile")).toEqual({ value: "performance", isCustom: true });
		expect(systemSettingsStore.getWithMeta("system.resources.diskThresholdPercent").isCustom).toBe(false);
	});

	test("get and getWithMeta agree on the default and on a runtime override", () => {
		expect(systemSettingsStore.get("system.resources.cpuProfile")).toBe("balanced");
		expect(systemSettingsStore.getWithMeta("system.resources.cpuProfile").value).toBe("balanced");

		systemSettingsStore.setRuntimeValue("system.resources.cpuProfile", "performance");
		expect(systemSettingsStore.get("system.resources.cpuProfile")).toBe("performance");
		expect(systemSettingsStore.getWithMeta("system.resources.cpuProfile").value).toBe("performance");
	});

	test("a runtime override array is what get returns, as a copy", () => {
		systemSettingsStore.setRuntimeValue("network.allowedOrigins", ["https://example.com"]);

		const origins = systemSettingsStore.get("network.allowedOrigins");
		expect(origins).toEqual(["https://example.com"]);

		origins.push("mutated-entry");
		expect(systemSettingsStore.get("network.allowedOrigins")).toEqual(["https://example.com"]);
		expect(systemSettingsStore.getWithMeta("network.allowedOrigins").value).toEqual(["https://example.com"]);
	});

	test("reading a prototype key throws instead of returning an inherited value", () => {
		expect(() => systemSettingsStore.get("__proto__")).toThrow(
			expect.objectContaining({ category: "internal", code: "settings.unknown_key" }),
		);
	});

	test("array settings come back as copies, never the shared default", () => {
		// Mutating a returned array must not leak into the next read.
		const origins = systemSettingsStore.get("network.allowedOrigins");
		origins.push("mutated-entry");
		expect(systemSettingsStore.get("network.allowedOrigins")).not.toContain("mutated-entry");
	});

	test("serializes an array as a JSON list", () => {
		expect(serializeSettingValue(["en", "de"])).toBe('["en","de"]');
		expect(serializeSettingValue([])).toBe("[]");
	});

	test("an out-of-range value falls back to the default instead of being stored", () => {
		const defaultValue = systemSettingsStore.get("system.resources.maxCpuCores");

		// The definition's range is 0-256, so 9999 is not stored as given.
		systemSettingsStore.setRuntimeValue("system.resources.maxCpuCores", 9999);

		expect(systemSettingsStore.get("system.resources.maxCpuCores")).toBe(defaultValue);
	});

	test("clearRuntimeValues restores every default", () => {
		systemSettingsStore.setRuntimeValue("system.resources.cpuProfile", "conservative");
		expect(systemSettingsStore.get("system.resources.cpuProfile")).toBe("conservative");

		systemSettingsStore.clearRuntimeValues();
		expect(systemSettingsStore.get("system.resources.cpuProfile")).toBe("balanced");
		expect(systemSettingsStore.hasCustom("system.resources.cpuProfile")).toBe(false);
	});

	test("reading an unknown key throws instead of returning undefined", () => {
		expect(() => systemSettingsStore.get("system.resources.doesNotExist")).toThrow(
			expect.objectContaining({ category: "internal", code: "settings.unknown_key" }),
		);
	});

	test("revision bumps on every write so derived views can memoize", () => {
		const before = systemSettingsStore.revision;

		systemSettingsStore.setRuntimeValue("system.resources.cpuProfile", "performance");
		const afterSet = systemSettingsStore.revision;
		expect(afterSet).toBe(before + 1);

		systemSettingsStore.deleteRuntimeValues(["system.resources.cpuProfile"]);
		const afterDelete = systemSettingsStore.revision;
		expect(afterDelete).toBe(afterSet + 1);

		systemSettingsStore.clearRuntimeValues();
		expect(systemSettingsStore.revision).toBe(afterDelete + 1);
	});
});
