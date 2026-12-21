import { describe, expect, it } from "bun:test";

import type { DetectedHwaccel } from "@/integrations/ffmpeg/capabilities/hwaccel.utils";

import { resolveTrickplayHwDecodeArgs, shouldHardwareDecodeTrickplay } from "./trickplay-decode.utils";

const VAAPI: DetectedHwaccel = { type: "vaapi", device: "/dev/dri/renderD128", h264Encoder: "h264_vaapi", hevcEncoder: "hevc_vaapi" };

describe("shouldHardwareDecodeTrickplay", () => {
	it("accepts 10-bit HEVC at 1080p-class width and above", () => {
		expect(shouldHardwareDecodeTrickplay({ codecName: "hevc", width: 1920, pixelFormat: "yuv420p10le" })).toBe(true);
		expect(shouldHardwareDecodeTrickplay({ codecName: "hevc", width: 3840, pixelFormat: "p010le" })).toBe(true);
	});

	it("rejects 8-bit HEVC, which was never measured", () => {
		expect(shouldHardwareDecodeTrickplay({ codecName: "hevc", width: 1920, pixelFormat: "yuv420p" })).toBe(false);
	});

	it("rejects 720p-class 10-bit HEVC", () => {
		expect(shouldHardwareDecodeTrickplay({ codecName: "hevc", width: 1280, pixelFormat: "yuv420p10le" })).toBe(false);
	});

	it("rejects H.264, whose A/B sign disagreed between sources", () => {
		expect(shouldHardwareDecodeTrickplay({ codecName: "h264", width: 1920, pixelFormat: "yuv420p" })).toBe(false);
		expect(shouldHardwareDecodeTrickplay({ codecName: "h264", width: 3840, pixelFormat: "yuv420p" })).toBe(false);
	});

	it("rejects a 10-bit codec that is not HEVC", () => {
		expect(shouldHardwareDecodeTrickplay({ codecName: "av1", width: 3840, pixelFormat: "yuv420p10le" })).toBe(false);
	});

	it("rejects a file with no video stream", () => {
		expect(shouldHardwareDecodeTrickplay(undefined)).toBe(false);
	});
});

describe("resolveTrickplayHwDecodeArgs", () => {
	it("builds the host accelerator's decode flags for a gated source", () => {
		expect(resolveTrickplayHwDecodeArgs({ codecName: "hevc", width: 1920, pixelFormat: "yuv420p10le" }, VAAPI)).toEqual([
			"-hwaccel",
			"vaapi",
			"-vaapi_device",
			"/dev/dri/renderD128",
		]);
	});

	it("adds no decode flags for a source the gate rejects", () => {
		expect(resolveTrickplayHwDecodeArgs({ codecName: "h264", width: 1920, pixelFormat: "yuv420p" }, VAAPI)).toEqual([]);
	});
});
