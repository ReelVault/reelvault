import { afterEach, expect, test } from "bun:test";

import { env } from "@/config/env.config";
import { systemSettingsStore } from "@/config/system-settings.store";
import { systemSettingsRepository } from "@/repositories/admin/system-settings.repository";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import {
	acknowledgeSettingsResetNotice,
	readSettingsResetNotice,
	recordSettingsResetNotice,
	settingsResetNoticePath,
} from "./settings-reset-notice.service";
import { SystemSettingsService } from "./system-settings.service";

useTestDatabase();

afterEach(() => {
	systemSettingsStore.clearRuntimeValues();
	removeTreeSync(settingsResetNoticePath(env.ROOT_DIR));
});

test("boot falls back to defaults for unknown and type-changed rows and persists one notice naming them", async () => {
	await systemSettingsRepository.setMany([
		{ key: "future.unknownSetting", value: "value" },
		{ key: "stream.maxSessions", value: "not-a-number" },
		{ key: "stream.maxSoftwareTranscodes", value: "3" },
	]);
	const service = new SystemSettingsService();

	await service.init();

	expect(systemSettingsStore.get("stream.maxSessions")).toBe(5);
	expect(systemSettingsStore.get("stream.maxSoftwareTranscodes")).toBe(3);
	expect(await readSettingsResetNotice(env.ROOT_DIR)).toEqual({
		resetKeys: ["future.unknownSetting", "stream.maxSessions"],
		detectedAt: expect.any(String),
	});

	expect(await acknowledgeSettingsResetNotice(env.ROOT_DIR)).toBe(true);
	expect(await readSettingsResetNotice(env.ROOT_DIR)).toBeNull();
});

test("a clean boot leaves no reset notice", async () => {
	await systemSettingsRepository.setMany([{ key: "stream.maxSoftwareTranscodes", value: "3" }]);
	const service = new SystemSettingsService();

	await service.init();

	expect(await readSettingsResetNotice(env.ROOT_DIR)).toBeNull();
});

test("an acknowledged notice stays gone after a restart with the same stored rows and reports only later new keys", async () => {
	await systemSettingsRepository.setMany([
		{ key: "future.unknownSetting", value: "value" },
		{ key: "stream.maxSessions", value: "not-a-number" },
	]);
	const firstBoot = new SystemSettingsService();
	await firstBoot.init();
	expect(await acknowledgeSettingsResetNotice(env.ROOT_DIR)).toBe(true);
	expect(await readSettingsResetNotice(env.ROOT_DIR)).toBeNull();

	const restarted = new SystemSettingsService();
	await restarted.init();
	expect(await readSettingsResetNotice(env.ROOT_DIR)).toBeNull();

	await recordSettingsResetNotice(["future.anotherSetting"], env.ROOT_DIR);
	expect(await readSettingsResetNotice(env.ROOT_DIR)).toEqual({
		resetKeys: ["future.anotherSetting"],
		detectedAt: expect.any(String),
	});
});

test("legacy string-array rows keep their readable entries instead of falling back to the default list", async () => {
	await systemSettingsRepository.setMany([
		{ key: "network.allowedOrigins", value: JSON.stringify(["https://ok.example", "not a valid origin"]) },
	]);
	const service = new SystemSettingsService();

	await service.init();

	expect(systemSettingsStore.get("network.allowedOrigins")).toEqual(["https://ok.example", "not a valid origin"]);
	expect(await readSettingsResetNotice(env.ROOT_DIR)).toBeNull();
});
