import { describe, expect, it, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ffMpegService } from "@/integrations/ffmpeg/ffmpeg.service";

import {
	buildBatchedFrameExtractionCommand,
	buildFrameExtractionCommand,
	buildPlaceholderFrameCommand,
	buildSingleFrameExtractionCommand,
	buildSpriteTileCommand,
} from "./ffmpeg.frame-extract";

describe("frame extraction commands", () => {
	it("builds a WebP frame command that seeks to the requested time and scales to the width", () => {
		expect(
			buildFrameExtractionCommand("/library/movie.mkv", {
				mediaFileId: "file-1",
				timeMs: 12_345,
				width: 640,
				format: "webp",
			}),
		).toEqual([
			"-hide_banner",
			"-loglevel",
			"error",
			"-threads",
			"1",
			"-ss",
			"12.345",
			"-protocol_whitelist",
			"file,crypto",
			"-i",
			"/library/movie.mkv",
			"-frames:v",
			"1",
			"-vf",
			"scale=640:-2",
			"-c:v",
			"libwebp",
			"-f",
			"image2pipe",
			"-",
		]);
	});

	// The plugin writes the frame to a temp file, so the command targets a file
	// and not the standard output. The output path is what production uses.
	it("writes the frame to the given file instead of the standard output", () => {
		expect(
			buildFrameExtractionCommand(
				"/library/movie.mkv",
				{ mediaFileId: "file-1", timeMs: 12_345, width: 640, format: "webp" },
				"/tmp/frame.webp",
			),
		).toEqual([
			"-hide_banner",
			"-loglevel",
			"error",
			"-threads",
			"1",
			"-ss",
			"12.345",
			"-protocol_whitelist",
			"file,crypto",
			"-i",
			"/library/movie.mkv",
			"-frames:v",
			"1",
			"-vf",
			"scale=640:-2",
			"-c:v",
			"libwebp",
			"-y",
			"/tmp/frame.webp",
		]);
	});
});

describe("frame extraction with hardware decoding", () => {
	it("puts the hardware decode arguments before the input", () => {
		const command = buildFrameExtractionCommand(
			"/library/movie.mkv",
			{ mediaFileId: "file-1", timeMs: 12_345, width: 640, format: "webp" },
			"/tmp/frame.webp",
			["-hwaccel", "cuda"],
		);

		expect(command).toEqual([
			"-hide_banner",
			"-loglevel",
			"error",
			"-hwaccel",
			"cuda",
			"-threads",
			"1",
			"-ss",
			"12.345",
			"-protocol_whitelist",
			"file,crypto",
			"-i",
			"/library/movie.mkv",
			"-frames:v",
			"1",
			"-vf",
			"scale=640:-2",
			"-c:v",
			"libwebp",
			"-y",
			"/tmp/frame.webp",
		]);
	});
});

describe("single frame extraction commands", () => {
	it("builds a padded frame command that writes to the given file", () => {
		expect(
			buildSingleFrameExtractionCommand({
				inputPath: "/library/movie.mkv",
				timeMs: 5_000,
				width: 320,
				height: 180,
				format: "webp",
				outputPath: "/tmp/frames/frame_0000.webp",
			}),
		).toEqual([
			"-hide_banner",
			"-loglevel",
			"error",
			"-threads",
			"1",
			"-ss",
			"5.000",
			"-protocol_whitelist",
			"file,crypto",
			"-i",
			"/library/movie.mkv",
			"-frames:v",
			"1",
			"-vf",
			"scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2:black",
			"-c:v",
			"libwebp",
			"-y",
			"/tmp/frames/frame_0000.webp",
		]);
	});

	it("puts the hardware decode arguments before the input", () => {
		expect(
			buildSingleFrameExtractionCommand({
				inputPath: "/library/movie.mkv",
				timeMs: 5_000,
				width: 320,
				height: 180,
				format: "jpeg",
				outputPath: "/tmp/frames/frame_0000.jpg",
				hwDecodeArgs: ["-hwaccel", "vaapi"],
			}),
		).toEqual([
			"-hide_banner",
			"-loglevel",
			"error",
			"-hwaccel",
			"vaapi",
			"-threads",
			"1",
			"-ss",
			"5.000",
			"-protocol_whitelist",
			"file,crypto",
			"-i",
			"/library/movie.mkv",
			"-frames:v",
			"1",
			"-vf",
			"scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2:black",
			"-c:v",
			"mjpeg",
			"-y",
			"/tmp/frames/frame_0000.jpg",
		]);
	});
});

describe("batched frame extraction commands", () => {
	it("maps every seek to its own single-threaded output", () => {
		expect(
			buildBatchedFrameExtractionCommand({
				inputPath: "/library/movie.mkv",
				frames: [
					{ timeMs: 5_000, outputPath: "/tmp/frames/frame_0000.webp" },
					{ timeMs: 15_000, outputPath: "/tmp/frames/frame_0001.webp" },
				],
				width: 320,
				height: 180,
				format: "webp",
			}),
		).toEqual([
			"-hide_banner",
			"-loglevel",
			"error",
			"-y",
			"-threads",
			"1",
			"-ss",
			"5.000",
			"-protocol_whitelist",
			"file,crypto",
			"-i",
			"/library/movie.mkv",
			"-threads",
			"1",
			"-ss",
			"15.000",
			"-protocol_whitelist",
			"file,crypto",
			"-i",
			"/library/movie.mkv",
			"-map",
			"0:v:0",
			"-frames:v",
			"1",
			"-vf",
			"scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2:black",
			"-c:v",
			"libwebp",
			"/tmp/frames/frame_0000.webp",
			"-map",
			"1:v:0",
			"-frames:v",
			"1",
			"-vf",
			"scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2:black",
			"-c:v",
			"libwebp",
			"/tmp/frames/frame_0001.webp",
		]);
	});

	it("applies hardware decode arguments to each input", () => {
		const command = buildBatchedFrameExtractionCommand({
			inputPath: "/library/movie.mkv",
			frames: [{ timeMs: 5_000, outputPath: "/tmp/frames/frame_0000.webp" }],
			width: 320,
			height: 180,
			format: "webp",
			hwDecodeArgs: ["-hwaccel", "vaapi"],
		});

		expect(command).toEqual([
			"-hide_banner",
			"-loglevel",
			"error",
			"-y",
			"-hwaccel",
			"vaapi",
			"-threads",
			"1",
			"-ss",
			"5.000",
			"-protocol_whitelist",
			"file,crypto",
			"-i",
			"/library/movie.mkv",
			"-map",
			"0:v:0",
			"-frames:v",
			"1",
			"-vf",
			"scale=320:180:force_original_aspect_ratio=decrease,pad=320:180:(ow-iw)/2:(oh-ih)/2:black",
			"-c:v",
			"libwebp",
			"/tmp/frames/frame_0000.webp",
		]);
	});
});

describe("five-seek batched frame extraction commands", () => {
	it("batches five seeks into one spawn with a mapped single-threaded output per seek", () => {
		const command = buildBatchedFrameExtractionCommand({
			inputPath: "/library/movie.mkv",
			frames: [
				{ timeMs: 5_000, outputPath: "/tmp/frames/frame_0000.webp" },
				{ timeMs: 15_000, outputPath: "/tmp/frames/frame_0001.webp" },
				{ timeMs: 25_000, outputPath: "/tmp/frames/frame_0002.webp" },
				{ timeMs: 35_000, outputPath: "/tmp/frames/frame_0003.webp" },
				{ timeMs: 45_000, outputPath: "/tmp/frames/frame_0004.webp" },
			],
			width: 320,
			height: 180,
			format: "webp",
		});

		expect(command.flatMap((arg, index) => (arg === "-ss" ? [command[index + 1]] : []))).toEqual([
			"5.000",
			"15.000",
			"25.000",
			"35.000",
			"45.000",
		]);
		expect(command.flatMap((arg, index) => (arg === "-threads" ? [command[index + 1]] : []))).toEqual(["1", "1", "1", "1", "1"]);
		expect(command.flatMap((arg, index) => (arg === "-map" ? [command[index + 1]] : []))).toEqual([
			"0:v:0",
			"1:v:0",
			"2:v:0",
			"3:v:0",
			"4:v:0",
		]);
		expect(command.filter((arg) => arg.endsWith(".webp"))).toEqual([
			"/tmp/frames/frame_0000.webp",
			"/tmp/frames/frame_0001.webp",
			"/tmp/frames/frame_0002.webp",
			"/tmp/frames/frame_0003.webp",
			"/tmp/frames/frame_0004.webp",
		]);
	});
});

describe("placeholder frame commands", () => {
	it("renders one black WebP at the tile size", () => {
		expect(buildPlaceholderFrameCommand(320, 180, "/tmp/placeholder.webp")).toEqual([
			"-hide_banner",
			"-loglevel",
			"error",
			"-protocol_whitelist",
			"lavfi",
			"-f",
			"lavfi",
			"-i",
			"color=c=black:s=320x180:d=1",
			"-frames:v",
			"1",
			"-c:v",
			"libwebp",
			"-y",
			"/tmp/placeholder.webp",
		]);
	});
});

describe("frame extraction input protocols", () => {
	test("refuses an http input URL", async () => {
		const directory = await mkdtemp(join(tmpdir(), "reelvault-frame-extract-http-"));
		const mediaPath = join(directory, "movie.ts");
		const server = Bun.serve({ port: 0, fetch: () => new Response(Bun.file(mediaPath)) });

		try {
			const generated = await ffMpegService.runToCompletion(
				["-y", "-v", "error", "-f", "lavfi", "-i", "testsrc=d=2:s=64x64:r=25", "-c:v", "mpeg2video", mediaPath],
				{ stdout: "ignore" },
			);
			expect(generated.exitCode).toBe(0);

			const command = buildFrameExtractionCommand(`http://127.0.0.1:${server.port}/movie.ts`, {
				mediaFileId: "file-1",
				timeMs: 500,
				format: "webp",
			});
			const result = await ffMpegService.runToCompletion(command);

			expect(result.exitCode).not.toBe(0);
			expect(result.stdout).toHaveLength(0);
		} finally {
			await server.stop(true);
			await rm(directory, { recursive: true, force: true });
		}
	});
});

describe("sprite tile commands", () => {
	it("tiles the extracted frames into a grid", () => {
		expect(buildSpriteTileCommand("/tmp/frames/frame_%04d.webp", 3, 2, "webp", "/tmp/sprite.webp")).toEqual([
			"-hide_banner",
			"-loglevel",
			"error",
			"-protocol_whitelist",
			"file,crypto",
			"-i",
			"/tmp/frames/frame_%04d.webp",
			"-vf",
			"tile=layout=3x2",
			"-c:v",
			"libwebp",
			"-y",
			"/tmp/sprite.webp",
		]);
	});
});
