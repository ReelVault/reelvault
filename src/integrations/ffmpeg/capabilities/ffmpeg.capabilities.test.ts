import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdtemp, readdir, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { systemSettingsStore } from "@/config/system-settings.store";
import { DomainError } from "@/utils/errors/domain.errors";

import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../tests/helpers/module-mock.helper";
import {
	capabilityFingerprint,
	type FfmpegCapabilities,
	getEffectiveHwaccel,
	getFfmpegCapabilities,
	initializeFfmpegCapabilities,
	supportsReadrateInitialBurst,
} from "./ffmpeg.capabilities";
import { parseEncoderNames } from "./probe.utils";

// Shaped after ffmpeg 7.1 output: nvenc/vaapi/amf carry the `D` flag
// (direct rendering) while qsv does not — the old letter-based regex silently
// dropped every `D` line, leaving only qsv encoders "detected".
const ENCODERS_OUTPUT = [
	"Encoders:",
	" V..... = Video",
	" A..... = Audio",
	" S..... = Subtitle",
	" .F.... = Frame-level multithreading",
	" ..S... = Slice-level multithreading",
	" ...X.. = Codec is experimental",
	" ....B. = Supports draw_horiz_band",
	" .....D = Supports direct rendering method 1",
	" ------",
	" V.....D aac    AAC (Advanced Audio Coding) (codec aac)",
	" V.....D h264_nvenc    NVIDIA NVENC H.264 encoder (codec h264)",
	" V..... h264_qsv    Quick Sync Video H.264 encoder (codec h264)",
	" V.....D h264_vaapi    VA-API H.264 encoder (codec h264)",
	" V.....D hevc_amf    AMD AMF HEVC encoder (codec hevc)",
	" V....XZ hevc_vaapi    VA-API HEVC encoder (codec hevc)",
	" V...... libx264    libx264 H.264 (codec h264)",
].join("\n");
const ENCODER_NAMES = ["aac", "h264_nvenc", "h264_qsv", "h264_vaapi", "hevc_amf", "hevc_vaapi", "libx264"];

const VERSION_OUTPUT = ["ffmpeg version 7.1 Copyright (c) 2000-2024 the FFmpeg developers", "built with gcc 14.2.1"].join("\n");
const FILTERS_OUTPUT = [
	"Filters:",
	"  T.. = Timeline support",
	"  .S. = Slice threading",
	"  ..C = Command support",
	" ... anullsink      A->N       Do absolutely nothing with the input audio.",
	" ... scale          V->V       Scale the input video size and/or convert the image format.",
	" ... tonemap        V->V       Conversion of tone mapping.",
	" ... zscale         V->V       Apply resizing, colorspace and bit depth conversion.",
].join("\n");
const HWACCELS_OUTPUT = ["Hardware acceleration methods:", "cuda", "vaapi"].join("\n");

// The four probes that initializeFfmpegCapabilities runs, keyed by the flag each one ends with.
const PROBE_OUTPUTS: Record<string, string> = {
	"-version": VERSION_OUTPUT,
	"-filters": FILTERS_OUTPUT,
	"-encoders": ENCODERS_OUTPUT,
	"-hwaccels": HWACCELS_OUTPUT,
};

// Per-probe exit codes; a failure case sets one flag and clears it in a
// finally block (re-initializing with the healthy probes) so later cases
// never see the failed probe.
const probeExitCodes: Record<string, number | undefined> = {};

// Counts every FFmpeg spawn (diagnostics and test encodes): a warm boot must spawn none.
let probeCalls = 0;

// The detected sets depend on the host's ffmpeg build and on the DRM render node,
// so the probe runner and the device lookup are replaced with fixed output.
mockModuleWithRealExports("@/integrations/ffmpeg/capabilities/probe.utils", {
	runFfmpegDiagnostic: (args: string[]) => {
		probeCalls++;
		const flag = args.at(-1) ?? "";
		const exitCode = probeExitCodes[flag] ?? 0;
		if (exitCode !== 0) return Promise.resolve({ exitCode, stdout: "", stderr: "probe failed", timedOut: false });

		const stdout = PROBE_OUTPUTS[flag];
		if (stdout === undefined) return Promise.resolve({ exitCode: 1, stdout: "", stderr: "no fixture for this probe", timedOut: false });

		return Promise.resolve({ exitCode: 0, stdout, stderr: "", timedOut: false });
	},
	getDetectedDriDevice: () => null,
});

afterAll(() => {
	restoreModuleMocks();
});

/** The persisted probe lives in the data cache directory; every case starts from a cold one. */
async function clearProbeCache(): Promise<void> {
	const entries = await readdir(serverConfig.paths.cache).catch(() => [] as string[]);
	for (const entry of entries) await rm(join(serverConfig.paths.cache, entry), { force: true });
}

beforeEach(clearProbeCache);

describe("FFmpeg Capabilities & HW Transcoding Abstraction", () => {
	it("keeps every encoder line, D-flagged or not, and skips the header, legend and separator", () => {
		expect(parseEncoderNames(ENCODERS_OUTPUT)).toEqual(new Set(ENCODER_NAMES));
	});

	it("returns an empty set for empty output", () => {
		expect(parseEncoderNames("").size).toBe(0);
	});

	it("reads the version, filters, encoders and accelerators from the probe output", async () => {
		const caps = await initializeFfmpegCapabilities();

		expect(caps.version).toBe("7.1");
		expect(caps.filters).toEqual(new Set(["anullsink", "scale", "tonemap", "zscale"]));
		expect(caps.encoders).toEqual(new Set(ENCODER_NAMES));
		expect(caps.hwaccels).toEqual(new Set(["cuda", "vaapi"]));
	});

	it("reports software when the configured accelerator fails its test encode", async () => {
		// The probe mock fails every test encode, so the pinned NVENC never verifies.
		systemSettingsStore.setRuntimeValue("ffmpeg.hwaccel", "nvenc");
		try {
			await initializeFfmpegCapabilities();

			expect(getEffectiveHwaccel()).toEqual({ type: "none", device: null, h264Encoder: "libx264", hevcEncoder: "libx265" });
		} finally {
			systemSettingsStore.clearRuntimeValues();
			await initializeFfmpegCapabilities();
		}
	});

	it("serves the initialized capabilities from the cache", async () => {
		const initialized = await initializeFfmpegCapabilities();

		expect(getFfmpegCapabilities()).toBe(initialized);
	});

	it("fingerprints the binary and its effective configuration in a stable order", () => {
		const capabilities: FfmpegCapabilities = {
			version: "7.1",
			filters: new Set(["zscale", "scale"]),
			encoders: new Set(["libx264", "h264_nvenc"]),
			hwaccels: new Set(["vaapi", "cuda"]),
			detectedHwaccel: { type: "none", device: null, h264Encoder: "libx264", hevcEncoder: "libx265" },
			verification: null,
			toneMappingMethod: "zscale",
		};

		expect(capabilityFingerprint(capabilities)).toBe(
			"version=7.1|encoders=h264_nvenc,libx264|hwaccels=cuda,vaapi|filters=scale,zscale|detected=none:-:libx264:libx265|toneMap=zscale",
		);
		expect(capabilityFingerprint({ ...capabilities, toneMappingMethod: "none" })).not.toBe(capabilityFingerprint(capabilities));
	});

	it("gates the initial read burst on FFmpeg 6.1, the version that added it", async () => {
		// `-readrate_initial_burst` is rejected by older builds, so the streaming
		// args may carry it only when the probed version is at least 6.1.
		const cases: Array<[version: string, supported: boolean]> = [
			["5.1", false],
			["6.0", false],
			["6.1", true],
			["n7.0", true],
			// A banner the probe could not parse (git builds, "unknown") must not enable the option.
			["unknown", false],
		];
		try {
			for (const [version, supported] of cases) {
				PROBE_OUTPUTS["-version"] = `ffmpeg version ${version} Copyright (c) 2000-2024 the FFmpeg developers`;
				// force: the persisted probe of the previous case must not answer for this one.
				await initializeFfmpegCapabilities({ force: true });

				expect(supportsReadrateInitialBurst()).toBe(supported);
			}
		} finally {
			PROBE_OUTPUTS["-version"] = VERSION_OUTPUT;
			await initializeFfmpegCapabilities({ force: true });
		}
	});

	it("rejects with ffmpeg.version_probe_failed when the version probe fails", async () => {
		probeExitCodes["-version"] = 1;
		try {
			let caught: unknown;
			try {
				await initializeFfmpegCapabilities();
			} catch (error) {
				caught = error;
			}
			if (!(caught instanceof DomainError)) throw new Error("expected a DomainError");

			expect(caught.category).toBe("internal");
			expect(caught.code).toBe("ffmpeg.version_probe_failed");
		} finally {
			probeExitCodes["-version"] = undefined;
			await initializeFfmpegCapabilities();
		}
	});

	it("continues with no filters and no tone mapping when the filters probe fails", async () => {
		probeExitCodes["-filters"] = 1;
		try {
			const caps = await initializeFfmpegCapabilities();

			expect(caps.version).toBe("7.1");
			expect(caps.filters).toEqual(new Set<string>());
			expect(caps.encoders).toEqual(new Set(ENCODER_NAMES));
			expect(caps.toneMappingMethod).toBe("none");
		} finally {
			probeExitCodes["-filters"] = undefined;
			await initializeFfmpegCapabilities();
		}
	});
});

describe("the persisted FFmpeg probe", () => {
	it("answers a warm boot from the persisted probe without spawning FFmpeg", async () => {
		await initializeFfmpegCapabilities();
		const callsAfterCold = probeCalls;
		const warm = await initializeFfmpegCapabilities();

		expect(probeCalls).toBe(callsAfterCold);
		expect(warm.version).toBe("7.1");
		expect(warm.filters).toEqual(new Set(["anullsink", "scale", "tonemap", "zscale"]));
		expect(warm.encoders).toEqual(new Set(ENCODER_NAMES));
		expect(warm.hwaccels).toEqual(new Set(["cuda", "vaapi"]));
		expect(warm.toneMappingMethod).toBe("zscale");
		expect(warm.detectedHwaccel).toEqual({ type: "none", device: null, h264Encoder: "libx264", hevcEncoder: "libx265" });
	});

	it("re-probes when the FFmpeg binary changed since the persisted probe", async () => {
		const directory = await mkdtemp(join(tmpdir(), "rv-ffmpeg-identity-"));
		const binary = join(directory, "ffmpeg");
		await writeFile(binary, "first");
		systemSettingsStore.setRuntimeValue("ffmpeg.path", binary);
		try {
			await initializeFfmpegCapabilities();
			const callsAfterFirst = probeCalls;
			await initializeFfmpegCapabilities();
			expect(probeCalls).toBe(callsAfterFirst);

			await writeFile(binary, "second");
			await utimes(binary, new Date(), new Date(Date.now() + 60_000));
			await initializeFfmpegCapabilities();

			expect(probeCalls).toBeGreaterThan(callsAfterFirst);
		} finally {
			systemSettingsStore.clearRuntimeValues();
			await rm(directory, { recursive: true, force: true });
		}
	});

	it("re-probes when the configured accelerator changed", async () => {
		await initializeFfmpegCapabilities();
		const callsAfterCold = probeCalls;
		systemSettingsStore.setRuntimeValue("ffmpeg.hwaccel", "vaapi");
		try {
			await initializeFfmpegCapabilities();

			expect(probeCalls).toBeGreaterThan(callsAfterCold);
		} finally {
			systemSettingsStore.clearRuntimeValues();
		}
	});

	it("re-probes when the persisted probe is unreadable", async () => {
		await initializeFfmpegCapabilities();
		for (const entry of await readdir(serverConfig.paths.cache)) {
			await writeFile(join(serverConfig.paths.cache, entry), "{ not json");
		}
		const callsAfterCold = probeCalls;
		await initializeFfmpegCapabilities();

		expect(probeCalls).toBeGreaterThan(callsAfterCold);
	});

	it("does not persist a degraded probe from a failed diagnostic", async () => {
		probeExitCodes["-filters"] = 1;
		try {
			await initializeFfmpegCapabilities();
		} finally {
			probeExitCodes["-filters"] = undefined;
		}
		const callsAfterDegraded = probeCalls;
		const caps = await initializeFfmpegCapabilities();

		expect(probeCalls).toBeGreaterThan(callsAfterDegraded);
		expect(caps.filters.size).toBe(4);
	});

	it("re-probes on a forced refresh even when the persisted probe matches", async () => {
		await initializeFfmpegCapabilities();
		const callsAfterCold = probeCalls;
		await initializeFfmpegCapabilities({ force: true });

		expect(probeCalls).toBeGreaterThan(callsAfterCold);
	});
});
