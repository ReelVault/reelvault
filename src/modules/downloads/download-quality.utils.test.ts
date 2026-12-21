import { afterEach, describe, expect, test } from "bun:test";

import { systemResourcesService } from "@/config/system-resources.service";

import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { buildDownloadInputArgs, buildDownloadOutputArgs, ffmpegTimeToSeconds, resolveDownloadQuality } from "./download-quality.utils";

const activeStubs: Array<{ restore(): void }> = [];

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
	test("original stream-copies with faststart and no re-encode", () => {
		activeStubs.push(stubMethod(systemResourcesService, "getFfmpegThreads", () => 3));

		expect(buildDownloadOutputArgs("original", 600)).toEqual(["-map", "0:v:0", "-map", "0:a:0?", "-c", "copy", "-movflags", "+faststart"]);
	});

	test("re-encode scales, caps bitrate, keeps duration and pins the thread budget", () => {
		activeStubs.push(stubMethod(systemResourcesService, "getFfmpegThreads", () => 3));

		expect(buildDownloadOutputArgs("720p-mobile", 600)).toEqual([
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

	test("splits the thread budget across concurrent downloads", () => {
		activeStubs.push(stubMethod(systemResourcesService, "getFfmpegThreads", () => 8));

		const args = buildDownloadOutputArgs("720p-mobile", 600, 2);

		expect(args[args.indexOf("-threads") + 1]).toBe("4");
	});
});

describe("buildDownloadInputArgs", () => {
	test("original stream-copies, so nothing is capped on the decoder", () => {
		expect(buildDownloadInputArgs("original")).toEqual([]);
	});

	test("caps the decoder of a re-encode with the download thread budget", () => {
		activeStubs.push(stubMethod(systemResourcesService, "getFfmpegThreads", () => 8));

		expect(buildDownloadInputArgs("720p-mobile", 2)).toEqual(["-threads", "4"]);
	});
});

describe("resolveDownloadQuality", () => {
	test("falls back to 720p for unknown quality", () => {
		expect(resolveDownloadQuality("8k-ultra").width).toBe(1280);
		expect(resolveDownloadQuality("original").videoBitrateKbps).toBe(0);
	});
});
