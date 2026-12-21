import { afterEach, describe, expect, test } from "bun:test";

import {
	PLUGIN_ACCESS_POLICY_TIMEOUT_MS,
	PLUGIN_ALLOWED_ARTIFACT_CONTENT_TYPES,
	PLUGIN_HOOK_TIMEOUT_MS,
	PLUGIN_MAX_ARTIFACT_BYTES,
	PLUGIN_MAX_ARTIFACT_TOTAL_BYTES,
	PLUGIN_MAX_BLOB_BYTES,
	PLUGIN_MAX_BLOB_RETENTION_MS,
	PLUGIN_MAX_BLOB_TOTAL_BYTES,
	PLUGIN_MAX_CONTENT_TYPE_LENGTH,
	PLUGIN_MAX_STORAGE_KEY_LENGTH,
	PLUGIN_MAX_STORAGE_VALUE_BYTES,
	PLUGIN_ROUTE_TIMEOUT_MS,
} from "@reelvault/sdk/common/plugin-runtime-limits";

import { env } from "@/config/env.config";
import { bootConfig, resetBootConfigSnapshot } from "@/config/server/boot.config";
import { loginAccountOverrideWarning } from "@/config/server/platform.config";
import { serverConfig } from "@/config/server/server.config";
import { systemResourcesService } from "@/config/system-resources.service";
import { systemSettingsStore } from "@/config/system-settings.store";

import { stubMethod } from "../../../tests/helpers/method-stub.helper";

describe("serverConfig tool paths", () => {
	afterEach(() => {
		systemSettingsStore.clearRuntimeValues();
		env.APP_FFMPEG_PATH = undefined;
		env.APP_FFPROBE_PATH = undefined;
	});

	test("defaults to the command names resolved through PATH", () => {
		// A developer shell with APP_FFMPEG_PATH exported must not change this default.
		env.APP_FFMPEG_PATH = undefined;
		env.APP_FFPROBE_PATH = undefined;

		expect(serverConfig.ffmpeg.path).toBe("ffmpeg");
		expect(serverConfig.ffprobe.path).toBe("ffprobe");
	});

	test("uses the environment fallback when the setting is not customized", () => {
		env.APP_FFMPEG_PATH = "/bundled/bin/ffmpeg";
		env.APP_FFPROBE_PATH = "/bundled/bin/ffprobe";

		expect(serverConfig.ffmpeg.path).toBe("/bundled/bin/ffmpeg");
		expect(serverConfig.ffprobe.path).toBe("/bundled/bin/ffprobe");
	});

	test("a customized setting wins over the environment fallback", () => {
		env.APP_FFMPEG_PATH = "/bundled/bin/ffmpeg";
		env.APP_FFPROBE_PATH = "/bundled/bin/ffprobe";
		systemSettingsStore.setRuntimeValue("ffmpeg.path", "/custom/ffmpeg");
		systemSettingsStore.setRuntimeValue("ffprobe.path", "/custom/ffprobe");

		expect(serverConfig.ffmpeg.path).toBe("/custom/ffmpeg");
		expect(serverConfig.ffprobe.path).toBe("/custom/ffprobe");
	});

	test("blank environment values are ignored", () => {
		env.APP_FFMPEG_PATH = "   ";
		env.APP_FFPROBE_PATH = "";

		expect(serverConfig.ffmpeg.path).toBe("ffmpeg");
		expect(serverConfig.ffprobe.path).toBe("ffprobe");
	});
});

describe("serverConfig worker time limits", () => {
	afterEach(() => {
		systemSettingsStore.clearRuntimeValues();
	});

	test("the library scan and download time limits follow the live settings", () => {
		systemSettingsStore.setRuntimeValue("workers.definitions.libraryScan.timeoutMs", 5_400_000);
		systemSettingsStore.setRuntimeValue("workers.definitions.downloadsProcess.timeoutMs", 3_600_000);

		expect(serverConfig.workers.definitions.libraryScan.timeoutMs).toBe(5_400_000);
		expect(serverConfig.workers.definitions.downloadsProcess.timeoutMs).toBe(3_600_000);
	});
});

describe("serverConfig downloads worker concurrency", () => {
	const activeStubs: Array<{ restore(): void }> = [];

	afterEach(() => {
		for (const stub of activeStubs.splice(0).toReversed()) stub.restore();
		systemSettingsStore.clearRuntimeValues();
	});

	test("the downloads worker concurrency follows the software-transcode budget, not the per-profile limit", () => {
		activeStubs.push(stubMethod(systemResourcesService, "getSoftwareTranscodeConcurrency", () => 3));
		systemSettingsStore.setRuntimeValue("downloads.maxConcurrentPerProfile", 5);

		expect(serverConfig.workers.definitions.downloadsProcess.concurrency).toBe(3);
	});

	test("downloads yield to playback: concurrency is the budget streams leave, floored at one", () => {
		activeStubs.push(stubMethod(systemResourcesService, "getSoftwareTranscodeConcurrency", () => 4));
		let activeStreams = 0;
		activeStubs.push(stubMethod(systemResourcesService, "getActiveSoftwareStreams", () => activeStreams));

		expect(serverConfig.workers.definitions.downloadsProcess.concurrency).toBe(4);
		activeStreams = 3;
		expect(serverConfig.workers.definitions.downloadsProcess.concurrency).toBe(1);
		// A fully booked budget still lets one download run: the registry reads 0 as "auto".
		activeStreams = 4;
		expect(serverConfig.workers.definitions.downloadsProcess.concurrency).toBe(1);
	});

	test("the shared budget is the admin-pinned limit when one is set", () => {
		activeStubs.push(stubMethod(systemResourcesService, "getSoftwareTranscodeConcurrency", () => 8));
		activeStubs.push(stubMethod(systemResourcesService, "getActiveSoftwareStreams", () => 1));
		systemSettingsStore.setRuntimeValue("stream.maxSoftwareTranscodes", 2);

		// Pinned to 2, one stream leaves one slot - not the derived 8 - 1.
		expect(serverConfig.workers.definitions.downloadsProcess.concurrency).toBe(1);
	});
});

describe("serverConfig HLS segment length", () => {
	afterEach(() => {
		resetBootConfigSnapshot();
		systemSettingsStore.clearRuntimeValues();
	});

	test("is fixed for the lifetime of the process so running transcodes keep their segment grid", () => {
		const atBoot = serverConfig.stream.hlsSegmentDurationSeconds;
		systemSettingsStore.setRuntimeValue("stream.hlsSegmentDurationSeconds", atBoot + 4);

		expect(serverConfig.stream.hlsSegmentDurationSeconds).toBe(atBoot);
		expect(bootConfig.stream.hlsSegmentDurationSeconds).toBe(atBoot);
	});
});

describe("serverConfig stream segment waits", () => {
	const activeStubs: Array<{ restore(): void }> = [];

	afterEach(() => {
		for (const stub of activeStubs.splice(0).toReversed()) stub.restore();
		systemSettingsStore.clearRuntimeValues();
	});

	test("the segment waits follow their settings, keeping the hardware scale multiplier", () => {
		activeStubs.push(stubMethod(systemResourcesService, "scaledTimeoutMs", (baseMs: number) => baseMs * 2));
		systemSettingsStore.setRuntimeValues({
			"stream.playlistTimeoutMs": 40_000,
			"stream.initialSegmentTimeoutMs": 9_000,
			"stream.seekSegmentTimeoutMs": 11_000,
			"stream.recoverySegmentTimeoutMs": 16_000,
		});

		expect(serverConfig.stream.playlistTimeoutMs).toBe(80_000);
		expect(serverConfig.stream.initialSegmentTimeoutMs).toBe(18_000);
		expect(serverConfig.stream.seekSegmentTimeoutMs).toBe(22_000);
		expect(serverConfig.stream.recoverySegmentTimeoutMs).toBe(32_000);
	});
});

describe("serverConfig load-test env hatches", () => {
	afterEach(() => {
		systemSettingsStore.clearRuntimeValues();
		env.REELVAULT_RATE_LIMIT_GLOBAL_MAX = undefined;
		env.REELVAULT_RATE_LIMIT_ROUTE_MULTIPLIER = undefined;
		env.REELVAULT_LOGIN_ACCOUNT_MAX_ATTEMPTS = undefined;
	});

	test("unset hatches leave the rate limits at their stored settings", () => {
		systemSettingsStore.setRuntimeValue("network.rateLimit.globalMax", 2500);
		systemSettingsStore.setRuntimeValue("network.rateLimit.routeMultiplier", 3);
		systemSettingsStore.setRuntimeValue("auth.rateLimit.loginAccountMaxAttempts", 20);

		expect(serverConfig.api.rateLimit.globalMax).toBe(2500);
		expect(serverConfig.api.rateLimit.routeMultiplier).toBe(3);
		expect(serverConfig.auth.loginAccountMaxAttempts).toBe(20);
	});

	test("a set hatch overrides the stored rate-limit setting", () => {
		systemSettingsStore.setRuntimeValue("network.rateLimit.globalMax", 2500);
		systemSettingsStore.setRuntimeValue("auth.rateLimit.loginAccountMaxAttempts", 20);
		env.REELVAULT_RATE_LIMIT_GLOBAL_MAX = 1_000_000;
		env.REELVAULT_RATE_LIMIT_ROUTE_MULTIPLIER = 100_000;
		env.REELVAULT_LOGIN_ACCOUNT_MAX_ATTEMPTS = 10_000_000;

		expect(serverConfig.api.rateLimit.globalMax).toBe(1_000_000);
		expect(serverConfig.api.rateLimit.routeMultiplier).toBe(100_000);
		expect(serverConfig.auth.loginAccountMaxAttempts).toBe(10_000_000);
	});

	test("warns only for a login throttle override outside the setting's 3..100 range", () => {
		expect(loginAccountOverrideWarning(undefined)).toBeNull();
		expect(loginAccountOverrideWarning(3)).toBeNull();
		expect(loginAccountOverrideWarning(100)).toBeNull();
		expect(loginAccountOverrideWarning(2)).toContain("REELVAULT_LOGIN_ACCOUNT_MAX_ATTEMPTS=2");
		expect(loginAccountOverrideWarning(10_000_000)).toContain("3..100");
	});
});

describe("serverConfig plugin limits", () => {
	test("storage, blob, artifact and runtime limits match the SDK plugin limits", () => {
		const plugins = serverConfig.plugins;

		expect(plugins.storage.maxKeyLength).toBe(PLUGIN_MAX_STORAGE_KEY_LENGTH);
		expect(plugins.storage.maxValueBytes).toBe(PLUGIN_MAX_STORAGE_VALUE_BYTES);
		expect(plugins.blobs.maxBlobBytes).toBe(PLUGIN_MAX_BLOB_BYTES);
		expect(plugins.blobs.maxStorageBytes).toBe(PLUGIN_MAX_BLOB_TOTAL_BYTES);
		expect(plugins.blobs.retentionMs).toBe(PLUGIN_MAX_BLOB_RETENTION_MS);
		expect(plugins.blobs.maxContentTypeLength).toBe(PLUGIN_MAX_CONTENT_TYPE_LENGTH);
		expect(plugins.artifacts.maxSizeBytes).toBe(PLUGIN_MAX_ARTIFACT_BYTES);
		expect(plugins.artifacts.maxTotalBytesPerPlugin).toBe(PLUGIN_MAX_ARTIFACT_TOTAL_BYTES);
		expect(plugins.artifacts.allowedContentTypes).toEqual([...PLUGIN_ALLOWED_ARTIFACT_CONTENT_TYPES]);
		expect(plugins.runtime.accessPolicyTimeoutMs).toBe(PLUGIN_ACCESS_POLICY_TIMEOUT_MS);
		expect(plugins.runtime.hookTimeoutMs).toBe(PLUGIN_HOOK_TIMEOUT_MS);
		expect(plugins.runtime.routeTimeoutMs).toBe(PLUGIN_ROUTE_TIMEOUT_MS);
	});
});
