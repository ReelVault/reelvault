import { afterEach, expect, test } from "bun:test";

import { systemSettingsStore } from "@/config/system-settings.store";

import { serverCapabilitiesService } from "./server-capabilities.service";

afterEach(() => {
	systemSettingsStore.clearRuntimeValues();
});

test("reports the cast setting as it is now, and discovery as off while no listener is bound", () => {
	systemSettingsStore.setRuntimeValue("cast.enabled", true);
	expect(serverCapabilitiesService.get()).toMatchObject({ cast: true, discovery: false });

	systemSettingsStore.setRuntimeValue("cast.enabled", false);
	expect(serverCapabilitiesService.get()).toMatchObject({ cast: false, discovery: false });
});
