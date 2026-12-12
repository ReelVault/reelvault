import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { needsAudioStartOffset, probeAudioStartOffsets } from "./audio-start-offset.resolver";

let dir = "";
let lateAudio = "";

beforeAll(async () => {
	dir = await mkdtemp(join(tmpdir(), "audio-start-"));
	lateAudio = join(dir, "late.mkv");
	const ffmpeg = Bun.spawn(
		[
			"ffmpeg",
			"-v",
			"error",
			"-y",
			"-f",
			"lavfi",
			"-i",
			"testsrc=size=64x64:rate=10:duration=12",
			"-itsoffset",
			"8",
			"-f",
			"lavfi",
			"-i",
			"sine=duration=3",
			"-map",
			"0:v",
			"-map",
			"1:a",
			"-c:v",
			"mpeg4",
			"-c:a",
			"ac3",
			lateAudio,
		],
		{ stderr: "pipe" },
	);
	expect(await ffmpeg.exited).toBe(0);
});

afterAll(async () => {
	await rm(dir, { recursive: true, force: true });
});

describe("probeAudioStartOffsets", () => {
	test("reports how long an audio track starts after the video", async () => {
		const offsets = await probeAudioStartOffsets(lateAudio, 0, [1]);

		expect(offsets.get(1)).toBeCloseTo(8, 1);
	});

	test("returns no offsets for a file that cannot be probed", async () => {
		const offsets = await probeAudioStartOffsets(join(dir, "missing.mkv"), 0, [1]);

		expect(offsets.size).toBe(0);
	});
});

describe("needsAudioStartOffset", () => {
	test("is true only when an AC3-family track is present", () => {
		expect(needsAudioStartOffset(["aac", "eac3"])).toBe(true);
		expect(needsAudioStartOffset(["aac", "opus"])).toBe(false);
	});
});
