import { describe, expect, test } from "bun:test";

import { isBitmapSubtitleFormat } from "@/modules/subtitles/content/subtitle-formats.utils";

import { buildWebVttBatchExtractionArgs, buildWebVttExtractionArgs } from "./ffmpeg-args.builder";

describe("buildWebVttExtractionArgs", () => {
	test("builds the exact FFmpeg argv for a WebVTT stream extraction", () => {
		const args = buildWebVttExtractionArgs("/media/movie.mkv", 3, "/tmp/sub-1.vtt.abc.tmp");

		expect(args).toEqual([
			"-nostdin",
			"-loglevel",
			"error",
			"-y",
			"-analyzeduration",
			"20M",
			"-probesize",
			"20M",
			"-threads",
			"1",
			"-protocol_whitelist",
			"file,crypto",
			"-i",
			"/media/movie.mkv",
			"-map",
			"0:3",
			"-f",
			"webvtt",
			"/tmp/sub-1.vtt.abc.tmp",
		]);
	});

	test("sizes the probe from the container tier", () => {
		const args = buildWebVttExtractionArgs("/media/movie.mp4", 2, "/tmp/sub-2.vtt", "mov,mp4,m4a,3gp,3g2,mj2");

		expect(args.slice(0, 10)).toEqual([
			"-nostdin",
			"-loglevel",
			"error",
			"-y",
			"-analyzeduration",
			"10M",
			"-probesize",
			"10M",
			"-threads",
			"1",
		]);
	});
});

describe("buildWebVttBatchExtractionArgs", () => {
	test("maps three text streams to three WebVTT outputs in one invocation", () => {
		const args = buildWebVttBatchExtractionArgs("/media/movie.mkv", [
			{ streamIndex: 2, outputFilePath: "/tmp/a.vtt.tmp" },
			{ streamIndex: 5, outputFilePath: "/tmp/b.vtt.tmp" },
			{ streamIndex: 7, outputFilePath: "/tmp/c.vtt.tmp" },
		]);

		expect(args).toEqual([
			"-nostdin",
			"-loglevel",
			"error",
			"-y",
			"-analyzeduration",
			"20M",
			"-probesize",
			"20M",
			"-threads",
			"1",
			"-protocol_whitelist",
			"file,crypto",
			"-i",
			"/media/movie.mkv",
			"-map",
			"0:2",
			"-f",
			"webvtt",
			"/tmp/a.vtt.tmp",
			"-map",
			"0:5",
			"-f",
			"webvtt",
			"/tmp/b.vtt.tmp",
			"-map",
			"0:7",
			"-f",
			"webvtt",
			"/tmp/c.vtt.tmp",
		]);
	});
});

describe("isBitmapSubtitleFormat", () => {
	test("recognizes bitmap subtitle codecs regardless of case", () => {
		expect(isBitmapSubtitleFormat("hdmv_pgs_subtitle")).toBeTrue();
		expect(isBitmapSubtitleFormat("PGSSUB")).toBeTrue();
		expect(isBitmapSubtitleFormat("Dvd_Subtitle")).toBeTrue();
		expect(isBitmapSubtitleFormat("dvb_teletext")).toBeTrue();
	});

	test("strips a leading extension dot before matching", () => {
		expect(isBitmapSubtitleFormat(".pgs")).toBeTrue();
		expect(isBitmapSubtitleFormat(".vobsub")).toBeTrue();
	});

	test("rejects text subtitle formats and empty input", () => {
		expect(isBitmapSubtitleFormat("subrip")).toBeFalse();
		expect(isBitmapSubtitleFormat("srt")).toBeFalse();
		expect(isBitmapSubtitleFormat("mov_text")).toBeFalse();
		expect(isBitmapSubtitleFormat("webvtt")).toBeFalse();
		expect(isBitmapSubtitleFormat("")).toBeFalse();
		expect(isBitmapSubtitleFormat(null)).toBeFalse();
		expect(isBitmapSubtitleFormat(undefined)).toBeFalse();
	});
});
