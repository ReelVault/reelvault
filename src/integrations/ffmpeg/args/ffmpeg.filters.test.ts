import { describe, expect, test } from "bun:test";
import { join } from "node:path";

import { ffMpegService } from "@/integrations/ffmpeg/ffmpeg.service";
import { ffProbeService } from "@/integrations/ffprobe/ffprobe.service";

import { useTempDir } from "../../../../tests/helpers/temp-dir.helper";
import { buildFitPadFilter, buildNoUpscaleFitPadFilter } from "./ffmpeg.filters";

describe("buildFitPadFilter", () => {
	test("pads to exactly the requested canvas", () => {
		expect(buildFitPadFilter(320, 180)).toBe("scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2:black");
	});
});

describe("buildNoUpscaleFitPadFilter", () => {
	test.each([
		{
			width: 1280,
			height: 720,
			expected: String.raw`scale=trunc(min(max(iw\,ih*a)\,min(1280\,720*a))/2)*2:trunc(min(max(iw/a\,ih)\,min(1280/a\,720))/2)*2,pad=iw:ih:(ow-iw)/2:(oh-ih)/2:black`,
		},
		{
			width: 1920,
			height: 1080,
			expected: String.raw`scale=trunc(min(max(iw\,ih*a)\,min(1920\,1080*a))/2)*2:trunc(min(max(iw/a\,ih)\,min(1920/a\,1080))/2)*2,pad=iw:ih:(ow-iw)/2:(oh-ih)/2:black`,
		},
		{
			width: 854,
			height: 480,
			expected: String.raw`scale=trunc(min(max(iw\,ih*a)\,min(854\,480*a))/2)*2:trunc(min(max(iw/a\,ih)\,min(854/a\,480))/2)*2,pad=iw:ih:(ow-iw)/2:(oh-ih)/2:black`,
		},
	])("builds the no-upscale fit-pad for a $width×$height target", ({ width, height, expected }) => {
		expect(buildNoUpscaleFitPadFilter(width, height)).toBe(expected);
	});
});

describe("no-upscale fit-pad against real ffmpeg", () => {
	const tempDir = useTempDir("reelvault-fitpad-");

	// `testsrc` (not `testsrc2`, which rounds odd sizes down) keeps the odd
	// rows odd; those sources encode as yuv444p because yuv420p cannot carry
	// an odd dimension at generation time.
	test.each([
		{ label: "1920x1080", width: 1920, height: 1080, expectedWidth: 1280, expectedHeight: 720, pixFmt: "yuv420p" },
		{ label: "1280x720", width: 1280, height: 720, expectedWidth: 1280, expectedHeight: 720, pixFmt: "yuv420p" },
		{ label: "854x480", width: 854, height: 480, expectedWidth: 854, expectedHeight: 480, pixFmt: "yuv420p" },
		{ label: "640x360", width: 640, height: 360, expectedWidth: 640, expectedHeight: 360, pixFmt: "yuv420p" },
		{ label: "640x480", width: 640, height: 480, expectedWidth: 640, expectedHeight: 480, pixFmt: "yuv420p" },
		{ label: "480x854", width: 480, height: 854, expectedWidth: 404, expectedHeight: 720, pixFmt: "yuv420p" },
		{ label: "641x361", width: 641, height: 361, expectedWidth: 640, expectedHeight: 360, pixFmt: "yuv444p" },
		{ label: "853x479", width: 853, height: 479, expectedWidth: 852, expectedHeight: 478, pixFmt: "yuv444p" },
	])(
		"a $label source encodes at its expected size under the 720p no-upscale fit-pad",
		async ({ label, width, height, expectedWidth, expectedHeight, pixFmt }) => {
			const sourcePath = join(tempDir(), `source-${label}.mp4`);
			const outputPath = join(tempDir(), `output-${label}.mp4`);

			const generated = await ffMpegService.runToCompletion(
				[
					"-y",
					"-f",
					"lavfi",
					"-i",
					`testsrc=size=${width}x${height}:rate=10:duration=0.5`,
					"-f",
					"lavfi",
					"-i",
					"sine=frequency=440:sample_rate=44100:duration=0.5",
					"-map",
					"0:v",
					"-map",
					"1:a",
					"-c:v",
					"libx264",
					"-preset",
					"ultrafast",
					"-pix_fmt",
					pixFmt,
					"-c:a",
					"aac",
					sourcePath,
				],
				{ stdout: "ignore" },
			);
			expect(generated.exitCode).toBe(0);

			const encoded = await ffMpegService.runToCompletion(
				[
					"-y",
					"-i",
					sourcePath,
					"-vf",
					buildNoUpscaleFitPadFilter(1280, 720),
					"-c:v",
					"libx264",
					"-threads",
					"1",
					"-preset",
					"veryfast",
					"-b:v",
					"2500k",
					"-c:a",
					"aac",
					"-b:a",
					"192k",
					outputPath,
				],
				{ stdout: "ignore" },
			);
			expect(encoded.exitCode).toBe(0);

			const probe = await ffProbeService.create().showFormat().showStreams().execute(outputPath);
			const video = probe.streams.find((stream) => stream.codec_type === "video");

			expect([video?.width, video?.height]).toEqual([expectedWidth, expectedHeight]);
		},
	);
});
