import { afterEach, describe, expect, it } from "bun:test";

import { systemSettingsStore } from "@/config/system-settings.store";

import { getDetectedDriDevice } from "./probe.utils";

const FIRST_DEVICE = "/dev/dri/renderD128";
const SECOND_DEVICE = "/dev/dri/renderD999";

afterEach(() => {
	systemSettingsStore.clearRuntimeValues();
});

describe("getDetectedDriDevice", () => {
	// The admin changes ffmpeg.hwaccelDevice at runtime and reloadFfmpeg() re-probes;
	// a process-lifetime memo would keep test-encoding the boot-time node.
	it("recomputes the DRM device when the configured device changes", () => {
		systemSettingsStore.setRuntimeValue("ffmpeg.hwaccelDevice", FIRST_DEVICE);
		expect(getDetectedDriDevice()).toBe(FIRST_DEVICE);

		systemSettingsStore.setRuntimeValue("ffmpeg.hwaccelDevice", SECOND_DEVICE);
		expect(getDetectedDriDevice()).toBe(SECOND_DEVICE);
	});
});
