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

	test("a unique-local or link-local IPv6 client address selects the LAN profile", () => {
		expect(classifyNetwork("fd00::1")).toBe("lan");
		expect(classifyNetwork("fe80::1")).toBe("lan");
		expect(classifyNetwork("::1")).toBe("lan");
	});

	test("an IPv4-mapped private IPv6 client address selects the LAN profile", () => {
		expect(classifyNetwork("::ffff:192.168.1.5")).toBe("lan");
	});

	test("a public IPv6 client address selects the WAN profile", () => {
		expect(classifyNetwork("2606:4700:4700::1111")).toBe("wan");
		expect(classifyNetwork("2001:db8::1")).toBe("wan");
	});

	test("a local hostname selects the LAN profile", () => {
		expect(classifyNetwork("living-room.lan")).toBe("lan");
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
