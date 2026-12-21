import { describe, expect, test } from "bun:test";

import type { PlaybackDecision, TranscodeConfig } from "@reelvault/sdk/common";

import { buildDirectStreamOutputArgs } from "./ffmpeg.direct-stream-args";

const config: TranscodeConfig = {
	maxSessions: 1,
	inactivityTimeout: 30_000,
	cleanupInterval: 10_000,
	tempRootDir: "/tmp/reelvault-test-transcodes",
	hlsSegmentDuration: 6,
};

const decision: PlaybackDecision = {
	mode: "direct-stream",
	videoTranscode: false,
	audioTranscode: false,
	audioStreamIndex: 2,
	reason: "Compatible streams",
};

/** The value that follows a flag: the builder pairs each option with its value. */
function valueAfter(args: string[], flag: string): string | undefined {
	const index = args.indexOf(flag);

	return index === -1 ? undefined : args[index + 1];
}

describe("buildDirectStreamOutputArgs", () => {
	test("copies both streams and strips the source metadata", () => {
		const args = buildDirectStreamOutputArgs(decision, config, 1, "/tmp/seg_%d.m4s");

		expect(valueAfter(args, "-codec:v:0")).toBe("copy");
		expect(valueAfter(args, "-codec:a:0")).toBe("copy");
		expect(valueAfter(args, "-map_metadata")).toBe("-1");
		expect(valueAfter(args, "-map_chapters")).toBe("-1");
	});

	test("maps the video and the chosen audio stream and drops the subtitles", () => {
		const args = buildDirectStreamOutputArgs(decision, config, 1, "/tmp/seg_%d.m4s");

		expect(args).toEqual(expect.arrayContaining(["-map", "0:v:0", "-map", "0:2?", "-map", "-0:s"]));
	});

	test("converts copied AAC to stream-level config so MPEG-TS audio can enter MP4", () => {
		const aac: PlaybackDecision = {
			...decision,
			reasons: { video: { code: "video.copy" }, audio: { code: "audio.copy", params: { codec: "aac" } } },
		};
		const mp3: PlaybackDecision = {
			...decision,
			reasons: { video: { code: "video.copy" }, audio: { code: "audio.copy", params: { codec: "mp3" } } },
		};

		expect(valueAfter(buildDirectStreamOutputArgs(aac, config, 0, "/tmp/seg_%d.m4s"), "-bsf:a:0")).toBe("aac_adtstoasc");
		expect(buildDirectStreamOutputArgs(mp3, config, 0, "/tmp/seg_%d.m4s")).not.toContain("-bsf:a:0");
	});

	test("tags an HEVC stream as hvc1 and leaves an H.264 stream untagged", () => {
		const hevc = buildDirectStreamOutputArgs({ ...decision, videoCodec: "hevc" }, config, 0, "/tmp/seg_%d.m4s");
		const avc = buildDirectStreamOutputArgs({ ...decision, videoCodec: "h264" }, config, 0, "/tmp/seg_%d.m4s");

		expect(hevc).toEqual(expect.arrayContaining(["-tag:v:0", "hvc1"]));
		expect(avc).not.toContain("-tag:v:0");
	});

	test("emits no thread flag on a copy-only remux", () => {
		const args = buildDirectStreamOutputArgs(decision, config, 1, "/tmp/seg_%d.m4s");

		expect(args.slice(0, 14)).toEqual([
			"-map_metadata",
			"-1",
			"-map_chapters",
			"-1",
			"-codec:v:0",
			"copy",
			"-codec:a:0",
			"copy",
			"-map",
			"0:v:0",
			"-map",
			"0:2?",
			"-map",
			"-0:s",
		]);
		expect(args.slice(-8)).toEqual([
			"-hls_flags",
			"independent_segments+temp_file+discont_start",
			"-hls_segment_options",
			"movflags=+frag_discont",
			"-start_number",
			"1",
			"-hls_segment_filename",
			"/tmp/seg_%d.m4s",
		]);
		expect(args).not.toContain("-threads");
	});

	test("starts the segment numbering at the requested segment", () => {
		const args = buildDirectStreamOutputArgs(decision, config, 7, "/tmp/seg_%d.m4s");

		expect(args).toEqual(expect.arrayContaining(["-start_number", "7"]));
		expect(args).toEqual(expect.arrayContaining(["-hls_segment_filename", "/tmp/seg_%d.m4s"]));
	});

	// A stream that starts mid-playback has to carry the discontinuity flag so
	// the player does not treat the first segment as a continuation.
	test("adds the discontinuity flag only when the stream starts mid-playback", () => {
		const resumed = buildDirectStreamOutputArgs(decision, config, 7, "/tmp/seg_%d.m4s");
		const fresh = buildDirectStreamOutputArgs(decision, config, 0, "/tmp/seg_%d.m4s");

		expect(resumed).toEqual(expect.arrayContaining(["-hls_flags", "independent_segments+temp_file+discont_start"]));
		expect(resumed).toEqual(expect.arrayContaining(["-hls_segment_options", "movflags=+frag_discont"]));
		expect(fresh).toEqual(expect.arrayContaining(["-hls_flags", "independent_segments+temp_file"]));
		expect(fresh).not.toContain("-hls_segment_options");
	});
});
