import { describe, expect, test } from "bun:test";
import { sep } from "node:path";

import type { PlaybackDecision } from "@reelvault/sdk/common";

import { buildDecisionStreamMapArgs, buildHlsOutputPath, buildStreamMapArgs } from "./ffmpeg.hls-muxer";

function decision(audioStreamIndex?: number): PlaybackDecision {
	const value: PlaybackDecision = {
		mode: "direct-stream",
		videoTranscode: false,
		audioTranscode: false,
		videoCodec: "h264",
		reason: "test",
		formatName: "matroska",
		durationSeconds: 60,
		sourceFps: 24,
		...(audioStreamIndex === undefined ? {} : { audioStreamIndex }),
	};

	return value;
}

describe("buildStreamMapArgs", () => {
	test("makes the default audio map optional so silent files still play", () => {
		expect(buildDecisionStreamMapArgs(decision())).toEqual(["-map", "0:v:0", "-map", "0:a:0?", "-map", "-0:s"]);
	});

	test("keeps an explicitly selected audio stream optional too", () => {
		expect(buildDecisionStreamMapArgs(decision(3))).toEqual(["-map", "0:v:0", "-map", "0:3?", "-map", "-0:s"]);
	});

	test("maps only the video and the audio stream when no option is set", () => {
		expect(buildStreamMapArgs({})).toEqual(["-map", "0:v:0", "-map", "0:a:0?"]);
	});

	test("maps an explicitly selected video stream instead of the first one", () => {
		expect(buildStreamMapArgs({ videoStreamIndex: 3 })).toEqual(["-map", "0:3", "-map", "0:a:0?"]);
	});

	test("maps the video stream carried by the playback decision", () => {
		expect(buildDecisionStreamMapArgs({ ...decision(2), videoStreamIndex: 3 })).toEqual(["-map", "0:3", "-map", "0:2?", "-map", "-0:s"]);
	});
});

describe("buildHlsOutputPath", () => {
	test("turns the host's own separators into forward slashes and keeps a POSIX backslash as a file-name character", () => {
		const outputDir = String.raw`C:\Users\me\AppData\Local\ReelVault\data\transcodes\s1`;
		const expectedDir = sep === "\\" ? "C:/Users/me/AppData/Local/ReelVault/data/transcodes/s1" : outputDir;

		expect(buildHlsOutputPath(outputDir, "playlist.m3u8")).toBe(`${expectedDir}/playlist.m3u8`);
	});

	test("keeps the segment number placeholder intact", () => {
		expect(buildHlsOutputPath("/transcodes/s1", "seg_%d.m4s")).toBe("/transcodes/s1/seg_%d.m4s");
	});

	test("leaves POSIX paths unchanged", () => {
		expect(buildHlsOutputPath("/tmp/transcodes/s1", "playlist.m3u8")).toBe("/tmp/transcodes/s1/playlist.m3u8");
	});
});
