import { afterEach, describe, expect, test } from "bun:test";
import { systemResourcesService } from "@/config/system-resources.service";
import { systemSettingsStore } from "@/config/system-settings.store";
import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import {
	cleanupIntervalMs,
	initialSegmentTimeoutMs,
	playlistTimeoutMs,
	recoverySegmentTimeoutMs,
	seekSegmentTimeoutMs,
} from "./stream-timings.utils";

const stubs: MethodStub[] = [];

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	systemSettingsStore.clearRuntimeValues();
});

describe("stream timing settings", () => {
	test("the base waits follow their settings, keeping the hardware scale multiplier", () => {
		stubs.push(stubMethod(systemResourcesService, "scaledTimeoutMs", (baseMs: number) => baseMs * 2));
		systemSettingsStore.setRuntimeValues({
			"stream.playlistTimeoutMs": 40_000,
			"stream.initialSegmentTimeoutMs": 9_000,
			"stream.seekSegmentTimeoutMs": 11_000,
			"stream.recoverySegmentTimeoutMs": 16_000,
			"stream.cleanupIntervalMs": 20_000,
		});

		expect(playlistTimeoutMs()).toBe(80_000);
		expect(initialSegmentTimeoutMs()).toBe(18_000);
		expect(seekSegmentTimeoutMs()).toBe(22_000);
		expect(recoverySegmentTimeoutMs()).toBe(32_000);
		expect(cleanupIntervalMs()).toBe(20_000);
	});

	test("defaults match the former literals when no setting was saved", () => {
		stubs.push(stubMethod(systemResourcesService, "scaledTimeoutMs", (baseMs: number) => baseMs));

		expect(playlistTimeoutMs()).toBe(30_000);
		expect(initialSegmentTimeoutMs()).toBe(8_000);
		expect(seekSegmentTimeoutMs()).toBe(10_000);
		expect(recoverySegmentTimeoutMs()).toBe(15_000);
		expect(cleanupIntervalMs()).toBe(10_000);
	});
});
