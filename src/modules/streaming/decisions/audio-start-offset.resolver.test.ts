import { afterAll, afterEach, beforeAll, describe, expect, mock, spyOn, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FFProbeBuilder } from "@/integrations/ffprobe/ffprobe.builder";
import { ffProbeService } from "@/integrations/ffprobe/ffprobe.service";
import { fileVersionSignature } from "@/utils/filesystem/file.utils";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../tests/helpers/module-mock.helper";
import { createAudioStartOffsetCache, needsAudioStartOffset, probeAudioStartOffsets } from "./audio-start-offset.resolver";

let signatureStats = 0;
const realFileVersionSignature = fileVersionSignature;
mockModuleWithRealExports("@/utils/filesystem/file.utils", {
	fileVersionSignature: async (path: string) => {
		signatureStats++;
		return await realFileVersionSignature(path);
	},
});

afterEach(() => {
	mock.restore();
	signatureStats = 0;
});

/**
 * A stand-in for the ffprobe process, the only thing replaced. It answers the
 * first packet of whichever stream `-select_streams` names, from literal
 * presentation times.
 */
function probeServingPts(firstPacketByStream: Readonly<Record<number, string>>): FFProbeBuilder {
	return new FFProbeBuilder(({ cmd }) => {
		const streamIndex = Number(cmd[cmd.indexOf("-select_streams") + 1]);
		const pts = firstPacketByStream[streamIndex];
		const packets = pts === undefined ? [] : [{ pts_time: pts }];

		return Promise.resolve({ exitCode: 0, stdout: JSON.stringify({ packets }), stderr: "", timedOut: false });
	});
}

function failingProbe(): FFProbeBuilder {
	return new FFProbeBuilder(() => Promise.resolve({ exitCode: 1, stdout: "", stderr: "Invalid data found", timedOut: false }));
}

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
	restoreModuleMocks();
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

	test("spawns no probe on a second resolve of the same file version and returns the same offsets", async () => {
		const file = join(dir, "cached.mkv");
		await writeFile(file, "cached-contents");
		const create = spyOn(ffProbeService, "create").mockImplementation(() =>
			probeServingPts({ 0: "1.000000", 1: "9.000000", 2: "3.000000" }),
		);

		const first = await probeAudioStartOffsets(file, 0, [1, 2]);
		const second = await probeAudioStartOffsets(file, 0, [1, 2]);

		expect(first.size).toBe(2);
		expect(first.get(1)).toBe(8);
		expect(first.get(2)).toBe(2);
		expect(second.size).toBe(2);
		expect(second.get(1)).toBe(8);
		expect(second.get(2)).toBe(2);
		// One probe per stream (video plus two audio) for the first resolve, none after.
		expect(create).toHaveBeenCalledTimes(3);
	});

	test("re-probes when the file version changes", async () => {
		const file = join(dir, "versioned.mkv");
		await writeFile(file, "version-one");
		let firstPackets: Record<number, string> = { 0: "1.000000", 1: "5.000000" };
		const create = spyOn(ffProbeService, "create").mockImplementation(() => probeServingPts(firstPackets));

		const before = await probeAudioStartOffsets(file, 0, [1]);
		await writeFile(file, "version-two-with-more-bytes");
		firstPackets = { 0: "1.000000", 1: "8.000000" };
		const after = await probeAudioStartOffsets(file, 0, [1]);

		expect(before.get(1)).toBe(4);
		expect(after.get(1)).toBe(7);
		expect(create).toHaveBeenCalledTimes(4);
	});

	test("retries a failed probe instead of serving the failure from cache", async () => {
		const file = join(dir, "retry.mkv");
		await writeFile(file, "retry-contents");
		let fail = true;
		const create = spyOn(ffProbeService, "create").mockImplementation(() =>
			fail ? failingProbe() : probeServingPts({ 0: "1.000000", 1: "9.000000" }),
		);

		const failed = await probeAudioStartOffsets(file, 0, [1]);
		fail = false;
		const retried = await probeAudioStartOffsets(file, 0, [1]);

		expect(failed.size).toBe(0);
		expect(retried.get(1)).toBe(8);
		expect(create).toHaveBeenCalledTimes(4);
	});

	test("stats the file once for a resolve across three streams", async () => {
		const file = join(dir, "one-stat.mkv");
		await writeFile(file, "one-stat-contents");
		const create = spyOn(ffProbeService, "create").mockImplementation(() =>
			probeServingPts({ 0: "1.000000", 1: "9.000000", 2: "3.000000" }),
		);

		const offsets = await probeAudioStartOffsets(file, 0, [1, 2]);
		const again = await probeAudioStartOffsets(file, 0, [1, 2]);

		expect(offsets.get(1)).toBe(8);
		expect(offsets.get(2)).toBe(2);
		expect(again.get(1)).toBe(8);
		expect(again.get(2)).toBe(2);
		// One stat per resolve (the cache key), none per stream probe.
		expect(signatureStats).toBe(2);
		expect(create).toHaveBeenCalledTimes(3);
	});

	test("bounds the offset cache to its newest entries", () => {
		const cache = createAudioStartOffsetCache({ maxSize: 2 });
		cache.set("first", new Map([[1, 8]]));
		cache.set("second", new Map([[1, 2]]));
		cache.set("third", new Map([[1, 3]]));

		expect(cache.get("first")).toBeNull();
		expect(cache.get("third")?.get(1)).toBe(3);
		cache.destroy();
	});
});

describe("needsAudioStartOffset", () => {
	test("is true only when an AC3-family track is present", () => {
		expect(needsAudioStartOffset(["aac", "eac3"])).toBe(true);
		expect(needsAudioStartOffset(["aac", "opus"])).toBe(false);
	});
});
