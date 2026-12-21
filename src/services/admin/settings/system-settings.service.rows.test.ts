import { afterEach, describe, expect, spyOn, test } from "bun:test";

import { systemSettingsStore } from "@/config/system-settings.store";
import { systemSettingsRepository } from "@/repositories/admin/system-settings.repository";

import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { systemSettingsService } from "./system-settings.service";

useTestDatabase();

afterEach(() => {
	systemSettingsStore.clearRuntimeValues();
});

describe("systemSettingsService row metadata", () => {
	test("reads the settings table once across init and the first getAll", async () => {
		await systemSettingsRepository.setMany([{ key: "stream.maxSessions", value: "8", lastModifiedBy: "admin-1" }]);
		// The service is a process-wide singleton; pin the runtime value so this case
		// measures the rowMeta read without depending on whether init() already ran.
		systemSettingsStore.setParsedRuntimeValue("stream.maxSessions", 8);
		const list = spyOn(systemSettingsRepository, "list");
		try {
			const grouped = await systemSettingsService.getAll();

			// The init read and the rowMeta read are the same statement on a cold start.
			expect(list.mock.calls.length).toBe(1);
			expect(grouped.streaming.find((item) => item.key === "stream.maxSessions")).toMatchObject({
				value: 8,
				isCustom: true,
				lastModifiedBy: "admin-1",
			});
		} finally {
			list.mockRestore();
		}
	});

	test("shows the saved timestamp and author after an update", async () => {
		await systemSettingsService.updateSettings({ "stream.maxSessions": 8 }, { actorUserId: "admin-7" });

		const grouped = await systemSettingsService.getAll();
		const [stored] = await systemSettingsRepository.list();
		const item = grouped.streaming.find((entry) => entry.key === "stream.maxSessions");

		expect(stored).toMatchObject({ key: "stream.maxSessions", lastModifiedBy: "admin-7" });
		expect(item).toMatchObject({
			value: 8,
			isCustom: true,
			lastModifiedBy: "admin-7",
			updatedAt: new Date(stored?.updatedAt ?? 0).toISOString(),
		});
	});

	test("drops the saved metadata after a reset", async () => {
		await systemSettingsService.updateSettings({ "stream.maxSessions": 8 }, { actorUserId: "admin-7" });
		await systemSettingsService.resetSettings(["stream.maxSessions"]);

		const grouped = await systemSettingsService.getAll();
		const item = grouped.streaming.find((entry) => entry.key === "stream.maxSessions");

		expect(item).toMatchObject({ value: 5, isCustom: false });
		expect(item?.updatedAt).toBeUndefined();
		expect(item?.lastModifiedBy).toBeUndefined();
	});
});
