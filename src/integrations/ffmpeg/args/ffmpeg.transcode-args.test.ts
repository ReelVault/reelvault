import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";

import type { PlaybackDecision, TranscodeConfig } from "@reelvault/sdk/common";

import { systemResourcesService } from "@/config/system-resources.service";
import { systemSettingsStore } from "@/config/system-settings.store";
import type { DetectedHwaccel } from "@/integrations/ffmpeg/capabilities/hwaccel.utils";
import type { ToneMapConfig } from "@/integrations/ffmpeg/capabilities/tone-mapping.resolver";

import { buildHwaccelInputArgs, buildToneMapFilterChain, buildTranscodeAudioArgs, buildTranscodeVideoArgs } from "./ffmpeg.transcode-args";

const RENDER_NODE = "/dev/dri/renderD128";
const TONEMAPX_CHAIN = "tonemapx=t=bt709:p=bt709:m=bt709:tonemap=bt2390:format=yuv420p";
const ZSCALE_CHAIN =
	"setparams=color_primaries=bt2020:color_trc=smpte2084:colorspace=bt2020nc,zscale=t=linear:npl=100,tonemap=bt2390:desat=0,zscale=p=bt709:t=bt709:m=bt709:r=tv,format=yuv420p";

const config: TranscodeConfig = {
	maxSessions: 5,
	inactivityTimeout: 90_000,
	cleanupInterval: 60_000,
	tempRootDir: "/tmp/reelvault-test",
	hlsSegmentDuration: 6,
};

const hw = (type: DetectedHwaccel["type"]): DetectedHwaccel => ({
	type,
	device: RENDER_NODE,
	h264Encoder: "h264",
	hevcEncoder: "hevc",
});

const toneMap = (method: ToneMapConfig["method"]): ToneMapConfig => ({ method, algorithm: "bt2390" });

const sdrDecision: PlaybackDecision = {
	mode: "transcode",
	videoTranscode: true,
	audioTranscode: false,
	videoCodec: "h264",
	reason: "test",
};

const hdrDecision: PlaybackDecision = {
	mode: "transcode",
	videoTranscode: true,
	audioTranscode: false,
	videoCodec: "h265",
	tonemap: true,
	tonemapTransfer: "smpte2084",
	reason: "video:h265 HDR10 → H.264, tone-mapped to SDR; test",
};

/** The value that follows a flag, or undefined when the flag is absent. */
function flagValue(args: string[], flag: string): string | undefined {
	const index = args.indexOf(flag);

	return index === -1 ? undefined : args[index + 1];
}

// The software encoder's preset, resolution cap and x264 lookahead all scale with
// the measured CPU speed. The factor is pinned to 1 for every test, and a test that
// needs another speed sets it here. A slow CI runner would otherwise see a different
// preset and cap, and the argument assertions would depend on the machine.
const speed = { factor: 1 };
const spies: Array<{ mockRestore(): void }> = [];

beforeEach(() => {
	spies.push(spyOn(systemResourcesService, "getSpeedFactor").mockImplementation(() => speed.factor));
});

afterEach(() => {
	speed.factor = 1;
	systemSettingsStore.clearRuntimeValues();
	for (const spy of spies.splice(0)) spy.mockRestore();
});

describe("buildToneMapFilterChain", () => {
	test("returns null for non-HDR decisions", () => {
		expect(buildToneMapFilterChain(sdrDecision, toneMap("tonemapx"))).toBeNull();
	});

	test("uses tonemapx when available", () => {
		expect(buildToneMapFilterChain(hdrDecision, toneMap("tonemapx"))).toBe(TONEMAPX_CHAIN);
	});

	test("zscale chain declares the incoming PQ transfer before conversion", () => {
		expect(buildToneMapFilterChain(hdrDecision, toneMap("zscale"))).toBe(ZSCALE_CHAIN);
	});

	test("returns null when no usable filter exists", () => {
		expect(buildToneMapFilterChain(hdrDecision, toneMap("none"))).toBeNull();
	});
});

describe("buildHwaccelInputArgs", () => {
	test.each([
		["nvenc", ["-hwaccel", "cuda", "-hwaccel_device", RENDER_NODE]],
		["vaapi", ["-hwaccel", "vaapi", "-vaapi_device", RENDER_NODE]],
		["qsv", ["-hwaccel", "qsv", "-hwaccel_device", RENDER_NODE]],
	] as const)("decodes a tone-mapped %s session into system memory, where the software filter can read it", (type, expected) => {
		expect(buildHwaccelInputArgs(hdrDecision, hw(type), toneMap("tonemapx"))).toEqual([...expected]);
	});

	test.each([
		["vaapi", ["-hwaccel", "vaapi", "-hwaccel_output_format", "vaapi", "-vaapi_device", RENDER_NODE]],
		["qsv", ["-hwaccel", "qsv", "-hwaccel_output_format", "qsv", "-hwaccel_device", RENDER_NODE]],
	] as const)("keeps the decoded frames of an SDR %s session on the GPU", (type, expected) => {
		expect(buildHwaccelInputArgs(sdrDecision, hw(type), toneMap("tonemapx"))).toEqual([...expected]);
	});

	test("never keeps NVENC frames on the GPU: the forced -pix_fmt needs a CPU scale filter", () => {
		const expected = ["-hwaccel", "cuda", "-hwaccel_device", RENDER_NODE];
		expect(buildHwaccelInputArgs(sdrDecision, hw("nvenc"), toneMap("tonemapx"))).toEqual(expected);
		expect(buildHwaccelInputArgs(hdrDecision, hw("nvenc"), toneMap("none"))).toEqual(expected);
	});

	test("allows a software decode fallback on VideoToolbox when its session limit is hit", () => {
		expect(buildHwaccelInputArgs(sdrDecision, hw("videotoolbox"), toneMap("none"))).toEqual(["-hwaccel", "videotoolbox", "-allow_sw", "1"]);
	});

	test("decodes AMF sessions through d3d11va into system memory", () => {
		expect(buildHwaccelInputArgs(sdrDecision, hw("amf"), toneMap("tonemapx"))).toEqual(["-hwaccel", "d3d11va"]);
	});

	test("adds no decode flags for the software encoder", () => {
		expect(buildHwaccelInputArgs(sdrDecision, hw("none"), toneMap("tonemapx"))).toEqual([]);
	});
});

describe("buildTranscodeVideoArgs", () => {
	test("SDR NVENC encodes with constant-quality VBR and a GOP tied to the HLS segments", () => {
		expect(buildTranscodeVideoArgs(sdrDecision, config, hw("nvenc"), toneMap("tonemapx"))).toEqual([
			"-c:v",
			"h264_nvenc",
			"-preset",
			"p4",
			"-tune",
			"ll",
			"-cq:v",
			"23",
			"-pix_fmt",
			"yuv420p",
			"-g",
			"144",
			"-keyint_min",
			"1",
			"-force_key_frames",
			"expr:gte(t,n_forced*6)",
		]);
	});

	test("tags a copied HEVC stream as hvc1 and leaves an H.264 stream untagged", () => {
		const copyDecision: PlaybackDecision = { ...sdrDecision, videoTranscode: false };
		const hevc = buildTranscodeVideoArgs({ ...copyDecision, videoCodec: "h265" }, config, undefined, toneMap("none"));
		const avc = buildTranscodeVideoArgs({ ...copyDecision, videoCodec: "h264" }, config, undefined, toneMap("none"));

		expect(hevc).toEqual(["-c:v", "copy", "-tag:v:0", "hvc1"]);
		expect(avc).toEqual(["-c:v", "copy"]);
	});

	test("HDR NVENC prepends the tone-map chain to the filter graph", () => {
		const args = buildTranscodeVideoArgs(hdrDecision, config, hw("nvenc"), toneMap("tonemapx"));

		expect(flagValue(args, "-vf")).toBe(TONEMAPX_CHAIN);
	});

	test("VAAPI converts every surface to nv12 so 10-bit HEVC sources reach h264_vaapi as 8-bit", () => {
		const args = buildTranscodeVideoArgs(sdrDecision, config, hw("vaapi"), toneMap("none"));

		expect(flagValue(args, "-vf")).toBe("hwupload,scale_vaapi=format=nv12");
	});

	test("HDR VAAPI uploads the tone-mapped frames to a GPU surface", () => {
		const args = buildTranscodeVideoArgs(hdrDecision, config, hw("vaapi"), toneMap("tonemapx"));

		expect(flagValue(args, "-vf")).toBe(`${TONEMAPX_CHAIN},format=nv12,hwupload`);
	});

	test("HDR libx264 prepends the zscale chain before the BT.709 tagging", () => {
		const args = buildTranscodeVideoArgs(hdrDecision, config, hw("none"), toneMap("zscale"));

		expect(flagValue(args, "-vf")?.split(",scale=")[0]).toBe(
			`${ZSCALE_CHAIN},setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709`,
		);
	});

	test("SDR libx264 starts its filter chain with the BT.709 tagging and no tone-map", () => {
		const args = buildTranscodeVideoArgs(sdrDecision, config, hw("none"), toneMap("none"));

		expect(flagValue(args, "-vf")?.split(",scale=")[0]).toBe("setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709");
	});

	// The scale expression uses ffmpeg's iw/ih/a variables, so the source size is
	// not an input to this builder. Assert the emitted expression instead of a
	// real encoded frame: the result of running ffmpeg depends on the build, and
	// the pinned CI binary has no PNG encoder.
	test.each([
		[1, "1920", "1080"],
		[0.5, "1280", "720"],
		[0.2, "854", "480"],
	] as const)("a software transcode at speed factor %s caps the scale filter at %sx%s", (factor, width, height) => {
		speed.factor = factor;
		const args = buildTranscodeVideoArgs(sdrDecision, config, hw("none"), toneMap("none"));

		expect(flagValue(args, "-vf")).toBe(
			`setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709,scale=trunc(min(max(iw\\,ih*a)\\,min(${width}\\,${height}*a))/2)*2:trunc(min(max(iw/a\\,ih)\\,min(${width}/a\\,${height}))/2)*2,format=yuv420p`,
		);
	});
});

describe("buildTranscodeVideoArgs encoder and rate settings", () => {
	test("libx264 sizes the GOP from the source frame rate", () => {
		const gopOf = (sourceFps?: number) => {
			const args = buildTranscodeVideoArgs({ ...sdrDecision, sourceFps }, config, hw("none"), toneMap("none"));

			return flagValue(args, "-g");
		};

		expect(gopOf()).toBe("144"); // no fps → 24 fps assumed → one 6 s segment
		expect(gopOf(24)).toBe("144");
		expect(gopOf(60)).toBe("360"); // clamped to 2.5 segments
	});

	// The accelerator is passed in, so the encoder does not depend on what the
	// host's ffmpeg build happens to support.
	test.each([
		["nvenc", "h264_nvenc"],
		["vaapi", "h264_vaapi"],
		["qsv", "h264_qsv"],
		["videotoolbox", "h264_videotoolbox"],
	] as const)("selects the %s hardware H.264 encoder", (type, encoder) => {
		expect(flagValue(buildTranscodeVideoArgs(sdrDecision, config, hw(type), toneMap("none")), "-c:v")).toBe(encoder);
	});

	test("libx264 uses the High profile, 4:2:0 pixels and segment-aligned forced keyframes", () => {
		const args = buildTranscodeVideoArgs({ ...sdrDecision, videoBitrateKbps: 3616 }, config, hw("none"), toneMap("none"));

		expect(flagValue(args, "-c:v")).toBe("libx264");
		expect(flagValue(args, "-profile:v")).toBe("high");
		expect(flagValue(args, "-pix_fmt")).toBe("yuv420p");
		expect(flagValue(args, "-force_key_frames")).toBe("expr:gte(t,n_forced*6)");
	});

	test("applies the configured x264 preset and CRF in a software transcode", () => {
		systemSettingsStore.setRuntimeValue("ffmpeg.preset", "ultrafast");
		systemSettingsStore.setRuntimeValue("ffmpeg.crf", 28);

		const args = buildTranscodeVideoArgs(sdrDecision, config, hw("none"), toneMap("none"));

		expect(flagValue(args, "-preset")).toBe("ultrafast");
		expect(flagValue(args, "-crf")).toBe("28");
		expect(flagValue(args, "-x264opts:0")).toBe("subme=0:me_range=16:rc_lookahead=10:me=hex:open_gop=0");
	});

	test.each([
		["veryfast", 1],
		["superfast", 0.35],
		["ultrafast", 0.2],
	] as const)("the auto preset is %s on a host at speed factor %s", (preset, factor) => {
		systemSettingsStore.setRuntimeValue("ffmpeg.preset", "auto");
		speed.factor = factor;

		expect(flagValue(buildTranscodeVideoArgs(sdrDecision, config, hw("none"), toneMap("none")), "-preset")).toBe(preset);
	});

	test("an explicit preset ignores the measured speed", () => {
		systemSettingsStore.setRuntimeValue("ffmpeg.preset", "medium");
		speed.factor = 0.2;

		expect(flagValue(buildTranscodeVideoArgs(sdrDecision, config, hw("none"), toneMap("none")), "-preset")).toBe("medium");
	});
});

describe("transcoded audio arguments", () => {
	const audioDecision: PlaybackDecision = { ...sdrDecision, audioTranscode: true, audioChannels: 6 };

	test("encodes a transcoded audio stream with AAC", () => {
		expect(buildTranscodeAudioArgs(audioDecision).slice(0, 2)).toEqual(["-c:a", "aac"]);
	});

	test("normalizes the transcoded audio timestamps after a seek", () => {
		const args = buildTranscodeAudioArgs({ ...sdrDecision, audioTranscode: true });

		expect(flagValue(args, "-af")).toBe("aresample=async=1:first_pts=0");
	});

	test("uses the configured audio bitrate and keeps the source channel count by default", () => {
		systemSettingsStore.setRuntimeValue("ffmpeg.audioBitrateKbps", 256);

		const args = buildTranscodeAudioArgs(audioDecision);

		expect(flagValue(args, "-b:a")).toBe("256k");
		expect(args.slice(args.indexOf("-ac"))).toEqual(["-ac", "6"]);
	});

	test("encodes 7.1 sources as 5.1, the most channels every browser accepts in AAC", () => {
		const args = buildTranscodeAudioArgs({ ...audioDecision, audioChannels: 8 });

		expect(args.slice(args.indexOf("-ac"))).toEqual(["-ac", "6"]);
	});

	test("downmixes to stereo when the setting is on", () => {
		systemSettingsStore.setRuntimeValue("ffmpeg.downmixToStereo", true);

		const args = buildTranscodeAudioArgs(audioDecision);

		expect(args.slice(args.indexOf("-ac"))).toEqual(["-ac", "2"]);
	});

	test("leaves a stereo source on the original filter chain", () => {
		systemSettingsStore.setRuntimeValue("audio.centerWeightedDownmix", true);
		systemSettingsStore.setRuntimeValue("audio.loudnorm", "on");

		const args = buildTranscodeAudioArgs({ ...audioDecision, audioChannels: 2 });

		expect(flagValue(args, "-af")).toBe("aresample=async=1:first_pts=0");
		expect(args.slice(args.indexOf("-ac"))).toEqual(["-ac", "2"]);
	});

	test("uses the centre-weighted pan matrix for a 5.1 downmix", () => {
		systemSettingsStore.setRuntimeValue("audio.centerWeightedDownmix", true);

		const args = buildTranscodeAudioArgs(audioDecision);

		expect(flagValue(args, "-af")).toBe(
			"aresample=async=1:first_pts=0,pan=stereo|c0=0.707*c0+0.8*c2+0.5*c3+0.354*c4+0.354*c5|c1=0.707*c1+0.8*c2+0.5*c3+0.354*c4+0.354*c5",
		);
		expect(args.slice(args.indexOf("-ac"))).toEqual(["-ac", "2"]);
	});

	test("adds loudnorm after the resample when normalization is on", () => {
		systemSettingsStore.setRuntimeValue("audio.loudnorm", "on");

		const args = buildTranscodeAudioArgs(audioDecision);

		expect(flagValue(args, "-af")).toBe("aresample=async=1:first_pts=0,loudnorm=I=-23:TP=-2:LRA=11");
		expect(args.slice(args.indexOf("-ac"))).toEqual(["-ac", "6"]);
	});

	test("normalizes only on a downmix in auto mode", () => {
		systemSettingsStore.setRuntimeValue("audio.loudnorm", "auto");

		expect(flagValue(buildTranscodeAudioArgs(audioDecision), "-af")).toBe("aresample=async=1:first_pts=0");
		systemSettingsStore.setRuntimeValue("audio.centerWeightedDownmix", true);
		expect(flagValue(buildTranscodeAudioArgs(audioDecision), "-af")).toContain("loudnorm=I=-23:TP=-2:LRA=11");
	});

	test("keeps the existing filter chain when normalization is off", () => {
		systemSettingsStore.setRuntimeValue("audio.loudnorm", "off");

		expect(flagValue(buildTranscodeAudioArgs(audioDecision), "-af")).toBe("aresample=async=1:first_pts=0");
	});

	test("copies audio untouched when no transcode is needed", () => {
		systemSettingsStore.setRuntimeValue("audio.loudnorm", "on");
		systemSettingsStore.setRuntimeValue("audio.centerWeightedDownmix", true);

		expect(buildTranscodeAudioArgs({ ...audioDecision, audioTranscode: false })).toEqual(["-c:a", "copy"]);
	});
});
