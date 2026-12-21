import { afterEach, describe, expect, test } from "bun:test";

import { systemResourcesService } from "@/config/system-resources.service";
import { type DetectedHwaccel, SOFTWARE_HWACCEL } from "@/integrations/ffmpeg/capabilities/hwaccel.utils";

import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { buildDownloadInputArgs, buildDownloadOutputArgs, ffmpegTimeToSeconds, resolveDownloadQuality } from "./download-quality.utils";

const activeStubs: Array<{ restore(): void }> = [];

const RENDER_NODE = "/dev/dri/renderD128";

const vaapi = (h264Encoder = "h264_vaapi"): DetectedHwaccel => ({
	type: "vaapi",
	device: RENDER_NODE,
	h264Encoder,
	hevcEncoder: "hevc_vaapi",
});
const nvenc = (): DetectedHwaccel => ({ type: "nvenc", device: "0", h264Encoder: "h264_nvenc", hevcEncoder: "hevc_nvenc" });
const videotoolbox = (): DetectedHwaccel => ({
	type: "videotoolbox",
	device: null,
	h264Encoder: "h264_videotoolbox",
	hevcEncoder: "hevc_videotoolbox",
});

afterEach(() => {
	for (const stub of activeStubs.splice(0).toReversed()) stub.restore();
});

describe("ffmpegTimeToSeconds", () => {
	test("parses HH:MM:SS.xx progress timestamps", () => {
		expect(ffmpegTimeToSeconds("00:00:00.00")).toBe(0);
		expect(ffmpegTimeToSeconds("00:01:30.40")).toBeCloseTo(90.4);
		expect(ffmpegTimeToSeconds("01:02:03.00")).toBe(3723);
	});

	test("rejects garbage as zero", () => {
		expect(ffmpegTimeToSeconds("not-a-time")).toBe(0);
	});
});

describe("buildDownloadOutputArgs", () => {
	test("original stream-copies with faststart and no re-encode even on a hardware host", () => {
		expect(buildDownloadOutputArgs("original", 600, 1, vaapi())).toEqual([
			"-map",
			"0:v:0",
			"-map",
			"0:a:0?",
			"-c",
			"copy",
			"-movflags",
			"+faststart",
		]);
	});

	test("re-encode scales, caps bitrate, keeps duration and pins the thread budget", () => {
		activeStubs.push(stubMethod(systemResourcesService, "getFfmpegThreads", () => 3));

		expect(buildDownloadOutputArgs("720p-mobile", 600, 1, SOFTWARE_HWACCEL)).toEqual([
			"-map",
			"0:v:0",
			"-map",
			"0:a:0?",
			"-vf",
			String.raw`scale=trunc(min(max(iw\,ih*a)\,min(1280\,720*a))/2)*2:trunc(min(max(iw/a\,ih)\,min(1280/a\,720))/2)*2,pad=iw:ih:(ow-iw)/2:(oh-ih)/2:black`,
			"-c:v",
			"libx264",
			"-threads",
			"3",
			"-preset",
			"veryfast",
			"-b:v",
			"2500k",
			"-maxrate",
			"3125k",
			"-bufsize",
			"5000k",
			"-c:a",
			"aac",
			"-b:a",
			"192k",
			"-movflags",
			"+faststart",
			"-t",
			"600",
		]);
	});

	test("omits the duration guard when the source duration is unknown", () => {
		activeStubs.push(stubMethod(systemResourcesService, "getFfmpegThreads", () => 8));

		expect(buildDownloadOutputArgs("720p-mobile", 0, 1, SOFTWARE_HWACCEL)).not.toContain("-t");
	});

	test("splits the thread budget across concurrent downloads", () => {
		activeStubs.push(stubMethod(systemResourcesService, "getFfmpegThreads", () => 8));

		const args = buildDownloadOutputArgs("720p-mobile", 600, 2, SOFTWARE_HWACCEL);

		expect(args[args.indexOf("-threads") + 1]).toBe("4");
	});

	test("the measured VAAPI host encodes on hardware after the software scale, at the same bitrate ceiling", () => {
		expect(buildDownloadOutputArgs("720p-mobile", 600, 1, vaapi())).toEqual([
			"-map",
			"0:v:0",
			"-map",
			"0:a:0?",
			"-vf",
			String.raw`scale=trunc(min(max(iw\,ih*a)\,min(1280\,720*a))/2)*2:trunc(min(max(iw/a\,ih)\,min(1280/a\,720))/2)*2,pad=iw:ih:(ow-iw)/2:(oh-ih)/2:black,format=nv12,hwupload`,
			"-c:v",
			"h264_vaapi",
			"-b:v",
			"2500k",
			"-maxrate",
			"3125k",
			"-bufsize",
			"5000k",
			"-c:a",
			"aac",
			"-b:a",
			"192k",
			"-movflags",
			"+faststart",
			"-t",
			"600",
		]);
	});

	test("keeps libx264 on an accelerator family that was never measured", () => {
		activeStubs.push(stubMethod(systemResourcesService, "getFfmpegThreads", () => 8));

		const args = buildDownloadOutputArgs("720p-mobile", 600, 1, nvenc());

		expect(args[args.indexOf("-c:v") + 1]).toBe("libx264");
	});

	test("keeps the software encoder when the probe found no hardware H.264 encoder", () => {
		activeStubs.push(stubMethod(systemResourcesService, "getFfmpegThreads", () => 8));

		const args = buildDownloadOutputArgs("720p-mobile", 600, 1, vaapi("libx264"));

		expect(args.slice(args.indexOf("-c:v"))).toEqual([
			"-c:v",
			"libx264",
			"-threads",
			"8",
			"-preset",
			"veryfast",
			"-b:v",
			"2500k",
			"-maxrate",
			"3125k",
			"-bufsize",
			"5000k",
			"-c:a",
			"aac",
			"-b:a",
			"192k",
			"-movflags",
			"+faststart",
			"-t",
			"600",
		]);
	});
});

describe("buildDownloadInputArgs", () => {
	test("original stream-copies, so nothing is capped on the decoder", () => {
		expect(buildDownloadInputArgs("original", 1, vaapi())).toEqual([]);
	});

	test("caps the decoder of a re-encode with the download thread budget", () => {
		activeStubs.push(stubMethod(systemResourcesService, "getFfmpegThreads", () => 8));

		expect(buildDownloadInputArgs("720p-mobile", 2, SOFTWARE_HWACCEL)).toEqual(["-threads", "4"]);
	});

	test("decodes on VAAPI into system RAM, because the software filters and encoder read the frames", () => {
		activeStubs.push(stubMethod(systemResourcesService, "getFfmpegThreads", () => 8));

		expect(buildDownloadInputArgs("720p-mobile", 1, vaapi())).toEqual(["-hwaccel", "vaapi", "-vaapi_device", RENDER_NODE, "-threads", "8"]);
	});

	test("lets VideoToolbox decode in software instead of failing on its session limit", () => {
		activeStubs.push(stubMethod(systemResourcesService, "getFfmpegThreads", () => 8));

		expect(buildDownloadInputArgs("720p-mobile", 1, videotoolbox())).toEqual([
			"-hwaccel",
			"videotoolbox",
			"-allow_sw",
			"1",
			"-threads",
			"8",
		]);
	});
});

describe("resolveDownloadQuality", () => {
	test("falls back to 720p for unknown quality", () => {
		expect(resolveDownloadQuality("8k-ultra").width).toBe(1280);
		expect(resolveDownloadQuality("original").videoBitrateKbps).toBe(0);
	});
});
