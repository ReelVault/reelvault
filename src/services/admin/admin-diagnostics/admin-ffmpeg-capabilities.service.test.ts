import { afterAll, beforeEach, describe, expect, test } from "bun:test";

import { initializeFfmpegCapabilities } from "@/integrations/ffmpeg/capabilities/ffmpeg.capabilities";

import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../tests/helpers/module-mock.helper";
import { adminFfmpegCapabilitiesService, refreshFfmpegCapabilities } from "./admin-ffmpeg-capabilities.service";

let version = "7.1";
let clears = 0;

const PROBE_OUTPUTS: Record<string, string> = {
	"-filters": "  ... scale          V->V       Scale the input video size and/or convert the image format.",
	"-encoders": " V..... libx264    libx264 H.264 (codec h264)",
	"-hwaccels": "Hardware acceleration methods:\ncuda",
};

mockModuleWithRealExports("@/integrations/ffmpeg/capabilities/probe.utils", {
	runFfmpegDiagnostic: (args: string[]) => {
		const flag = args.at(-1) ?? "";
		const stdout = flag === "-version" ? `ffmpeg version ${version} Copyright (c) 2000-2024 the FFmpeg developers` : PROBE_OUTPUTS[flag];
		if (stdout === undefined) return Promise.resolve({ exitCode: 1, stdout: "", stderr: "no fixture for this probe", timedOut: false });

		return Promise.resolve({ exitCode: 0, stdout, stderr: "", timedOut: false });
	},
	getDetectedDriDevice: () => null,
});
mockModuleWithRealExports("@/integrations/ffprobe/ffprobe.builder", { clearFFProbeCache: () => clears++ });

afterAll(async () => {
	restoreModuleMocks();
	// Re-probe the real binary: the global capability snapshot is process-wide and
	// other files must not inherit this file's fixture outputs. Forced: the probe
	// persisted the fixture result under the real binary's key.
	await initializeFfmpegCapabilities({ force: true });
});

beforeEach(async () => {
	version = "7.1";
	clears = 0;
	await initializeFfmpegCapabilities({ force: true });
});

describe("refreshFfmpegCapabilities", () => {
	test("keeps cached ffprobe results when the re-probed binary is unchanged", async () => {
		const refreshed = await refreshFfmpegCapabilities();

		expect(refreshed).toBe(false);
		expect(clears).toBe(0);
	});

	test("clears cached ffprobe results when the re-probed version changes", async () => {
		version = "8.0";

		const refreshed = await refreshFfmpegCapabilities();

		expect(refreshed).toBe(true);
		expect(clears).toBe(1);
	});

	test("an explicit refresh clears the cache and returns the newly probed view", async () => {
		version = "8.0";

		const view = await adminFfmpegCapabilitiesService.refreshCapabilities();

		expect(view.version).toBe("8.0");
		expect(clears).toBe(1);
	});
});
