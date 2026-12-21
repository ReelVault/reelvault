import { afterEach, describe, expect, it } from "bun:test";

import { rejectPluginHook } from "@reelvault/sdk/plugin";

import { systemSettingsStore } from "@/config/system-settings.store";

import { useTestDatabase } from "../helpers/test-database.helper";
import { waitFor } from "../helpers/wait.helper";

const { pluginHookBus } = await import("@/system/extensions/plugin.hooks");
const { pluginEventBus } = await import("@/system/extensions/plugin.events");
const { systemSettingsService } = await import("@/services/admin/settings/system-settings.service");

const RETRY = "stream.sessionLimitRetryAfterSeconds";
const GRACE = "stream.switchReleaseGraceMs";

useTestDatabase();

const unsubscribers: Array<() => void> = [];

afterEach(() => {
	for (const unsubscribe of unsubscribers.splice(0)) unsubscribe();
	systemSettingsStore.clearRuntimeValues();
});

describe("beforeSettingsUpdate hook on settings update", () => {
	it("stores the value a hook changes within the setting's range", async () => {
		unsubscribers.push(
			pluginHookBus.register("settings-plugin", "beforeSettingsUpdate", ({ candidate }) => ({
				changes: { ...candidate.changes, [RETRY]: 60 },
			})),
		);

		await systemSettingsService.updateSettings({ [RETRY]: 45 });

		expect(systemSettingsStore.get(RETRY)).toBe(60);
	});

	it("stores the sent values when a hook keeps the candidate by returning nothing", async () => {
		unsubscribers.push(pluginHookBus.register("settings-plugin", "beforeSettingsUpdate", () => undefined));

		await systemSettingsService.updateSettings({ [RETRY]: 45, [GRACE]: 5000 });

		expect(systemSettingsStore.get(RETRY)).toBe(45);
		expect(systemSettingsStore.get(GRACE)).toBe(5000);
	});

	it("stores the sent values when a hook echoes the candidate it was given", async () => {
		unsubscribers.push(pluginHookBus.register("settings-plugin", "beforeSettingsUpdate", ({ candidate }) => candidate));

		await systemSettingsService.updateSettings({ [RETRY]: 45, [GRACE]: 5000 });

		expect(systemSettingsStore.get(RETRY)).toBe(45);
		expect(systemSettingsStore.get(GRACE)).toBe(5000);
	});

	it("drops a key a hook removes from the update", async () => {
		unsubscribers.push(
			pluginHookBus.register("settings-plugin", "beforeSettingsUpdate", ({ candidate }) => ({
				changes: { [RETRY]: candidate.changes[RETRY] },
			})),
		);

		await systemSettingsService.updateSettings({ [RETRY]: 45, [GRACE]: 5000 });

		expect(systemSettingsStore.get(RETRY)).toBe(45);
		expect(systemSettingsStore.get(GRACE)).toBe(2000);
	});

	it("refuses a hook value outside the setting's range and stores nothing", async () => {
		unsubscribers.push(
			pluginHookBus.register("settings-plugin", "beforeSettingsUpdate", ({ candidate }) => ({
				changes: { ...candidate.changes, [RETRY]: 301 },
			})),
		);

		await expect(systemSettingsService.updateSettings({ [RETRY]: 45 })).rejects.toMatchObject({
			category: "validation",
			code: "plugin.hook_candidate_invalid",
		});
		expect(systemSettingsStore.get(RETRY)).toBe(15);
	});

	it("refuses a hook that adds a key the administrator did not send", async () => {
		unsubscribers.push(
			pluginHookBus.register("settings-plugin", "beforeSettingsUpdate", ({ candidate }) => ({
				changes: { ...candidate.changes, [GRACE]: 5000 },
			})),
		);

		await expect(systemSettingsService.updateSettings({ [RETRY]: 45 })).rejects.toMatchObject({
			category: "validation",
			code: "plugin.hook_candidate_invalid",
		});
		expect(systemSettingsStore.get(RETRY)).toBe(15);
		expect(systemSettingsStore.get(GRACE)).toBe(2000);
	});

	it("surfaces a hook rejection to the caller and stores nothing", async () => {
		unsubscribers.push(
			pluginHookBus.register("settings-plugin", "beforeSettingsUpdate", () => {
				rejectPluginHook("settings are locked");
			}),
		);

		await expect(systemSettingsService.updateSettings({ [RETRY]: 45 })).rejects.toMatchObject({
			category: "forbidden",
			code: "plugin.hook_rejected",
		});
		expect(systemSettingsStore.get(RETRY)).toBe(15);
	});
});

describe("settings.updated event", () => {
	it("announces the keys an update stored", async () => {
		const received: string[][] = [];
		unsubscribers.push(
			pluginEventBus.on("event-observer", "settings.updated", (payload) => {
				received.push(payload.keys);
			}),
		);

		await systemSettingsService.updateSettings({ [RETRY]: 45, [GRACE]: 5000 });
		await waitFor(() => received.length === 1);

		expect(received).toEqual([[RETRY, GRACE]]);
	});
});
