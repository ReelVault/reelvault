import { afterEach, describe, expect, test } from "bun:test";
import { systemSettingsStore } from "@/config/system-settings.store";
import { classifyNetwork, resolveQualityProfile } from "./quality-profile.resolver";

describe("network quality profile", () => {
	afterEach(() => systemSettingsStore.clearRuntimeValues());

	test("a private client address selects the LAN profile", () => {
		expect(classifyNetwork("192.168.1.20")).toBe("lan");
	});

	test("a public client address selects the WAN profile", () => {
		expect(classifyNetwork("8.8.8.8")).toBe("wan");
	});

	test("an unknown client address falls back to the WAN profile", () => {
		expect(classifyNetwork(null)).toBe("wan");
	});

	test("LAN requests read the LAN bitrate limit", () => {
		systemSettingsStore.setRuntimeValue("stream.lanQualityProfileKbps", 8000);
		systemSettingsStore.setRuntimeValue("stream.wanQualityProfileKbps", 2500);

		expect(resolveQualityProfile("lan")).toEqual({ name: "lan", bitrateKbps: 8000 });
	});

	test("WAN requests read the WAN bitrate limit", () => {
		systemSettingsStore.setRuntimeValue("stream.lanQualityProfileKbps", 8000);
		systemSettingsStore.setRuntimeValue("stream.wanQualityProfileKbps", 2500);

		expect(resolveQualityProfile("wan")).toEqual({ name: "wan", bitrateKbps: 2500 });
	});

	test("an unconfigured profile does not cap the stream", () => {
		expect(resolveQualityProfile("lan")).toEqual({ name: "lan", bitrateKbps: 0 });
		expect(resolveQualityProfile("wan")).toEqual({ name: "wan", bitrateKbps: 0 });
	});
});
