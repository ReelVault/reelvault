import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Subprocess } from "bun";

import { systemResourcesService } from "@/config/system-resources.service";
import { ffMpegService } from "@/integrations/ffmpeg/ffmpeg.service";

import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../../tests/helpers/module-mock.helper";
import { createMockPlaybackDecision } from "../../../../../tests/helpers/streaming.helper";
import { TranscodeStrategy } from "./transcode.strategy";

const config = {
	maxSessions: 2,
	inactivityTimeout: 60_000,
	cleanupInterval: 60_000,
	tempRootDir: "/tmp/reelvault-strategies",
	hlsSegmentDuration: 4,
};

// The accelerator is a probe of the host, so the test replaces it: the log must
// report the accelerator that encodes, not the one the machine happens to have.
// Initial-burst support follows the same rule: the test decides what the probed
// FFmpeg build supports instead of depending on the host's binary.
let initialBurstSupported = true;
mockModuleWithRealExports("@/integrations/ffmpeg/capabilities/ffmpeg.capabilities", {
	getEffectiveHwaccel: () => ({ type: "nvenc", device: null, h264Encoder: "h264_nvenc", hevcEncoder: "hevc_nvenc" }),
	supportsReadrateInitialBurst: () => initialBurstSupported,
});

const fakeSubprocess = {
	pid: 1,
	exitCode: null,
	signalCode: null,
	exited: new Promise<never>(() => {
		// never settles — the fake process is never asked to exit
	}),
	kill: () => {
		// nothing to kill
	},
} as unknown as Subprocess;

let progressRegistrations = 0;

/** A builder that records nothing and starts no process. */
function stubFfmpegBuilder(onInputArgs?: (args: string[]) => void, onOutputArgs?: (args: string[]) => void): void {
	progressRegistrations = 0;
	const builder = {
		inputArgs: (args: string[]) => {
			onInputArgs?.(args);

			return builder;
		},
		input: () => builder,
		outputArgs: (args: string[]) => {
			onOutputArgs?.(args);

			return builder;
		},
		withOperationLog: () => builder,
		purpose: () => builder,
		label: () => builder,
		onError: () => builder,
		onProgress: () => {
			progressRegistrations += 1;

			return builder;
		},
		onExit: () => builder,
		run: () => fakeSubprocess,
	};
	spyOn(ffMpegService, "create").mockReturnValue(builder as unknown as ReturnType<typeof ffMpegService.create>);
}

const spies: Array<{ mockRestore(): void }> = [];

afterEach(() => {
	spyOn(ffMpegService, "create").mockRestore();
	for (const spy of spies.splice(0)) spy.mockRestore();
	initialBurstSupported = true;
});

afterAll(() => {
	restoreModuleMocks();
});

describe("transcode strategy", () => {
	test("refuses to start without an input file", async () => {
		const strategy = new TranscodeStrategy(config);

		await expect(
			strategy.startSession({
				sessionId: "s1",
				inputPath: "/nonexistent/input.mkv",
				outputDir: "/tmp/reelvault-strategies/s1",
				decision: createMockPlaybackDecision({ mode: "transcode" }),
				startTime: 0,
			}),
		).rejects.toMatchObject({ category: "not_found", code: "media_file.missing" });
	});

	// The configured setting ("auto", "none") says nothing about what encodes
	// the stream. The log has to name the accelerator and its encoder.
	test("logs the accelerator that encodes the stream", async () => {
		const root = mkdtempSync(join(tmpdir(), "reelvault-strategy-log-"));
		const input = join(root, "input.mkv");
		writeFileSync(input, "not-a-real-media-file");
		const strategy = new TranscodeStrategy(config);
		stubFfmpegBuilder();
		const entries: Array<{ message: string; meta: unknown }> = [];
		spyOn(strategy.logger, "debug").mockImplementation((message: string, meta?: unknown) => {
			entries.push({ message, meta });
		});

		await strategy.startSession({
			sessionId: "s1",
			inputPath: input,
			outputDir: join(root, "out"),
			decision: createMockPlaybackDecision({ mode: "transcode", videoTranscode: true }),
			startTime: 0,
		});

		const video = entries.find((entry) => entry.message === "Transcoding video");
		expect(video?.meta).toMatchObject({ sessionId: "s1", accelerator: "nvenc", encoder: "h264_nvenc" });
	});

	test("logs the software encoder when no accelerator is in use", async () => {
		const root = mkdtempSync(join(tmpdir(), "reelvault-strategy-log-"));
		const input = join(root, "input.mkv");
		writeFileSync(input, "not-a-real-media-file");
		const strategy = new TranscodeStrategy(config);
		stubFfmpegBuilder();
		const entries: Array<{ message: string; meta: unknown }> = [];
		spyOn(strategy.logger, "debug").mockImplementation((message: string, meta?: unknown) => {
			entries.push({ message, meta });
		});

		await strategy.startSession({
			sessionId: "s2",
			inputPath: input,
			outputDir: join(root, "out"),
			decision: createMockPlaybackDecision({ mode: "transcode", videoTranscode: true, forceSoftware: true }),
			startTime: 0,
		});

		const video = entries.find((entry) => entry.message === "Transcoding video");
		expect(video?.meta).toMatchObject({ sessionId: "s2", accelerator: "none", encoder: "libx264" });
	});

	test("omits the input seek at the default start time", async () => {
		const root = mkdtempSync(join(tmpdir(), "reelvault-transcode-args-"));
		const input = join(root, "input.mkv");
		writeFileSync(input, "not-a-real-media-file");
		let captured: string[] = [];
		stubFfmpegBuilder((args) => {
			captured = args;
		});

		await new TranscodeStrategy(config).startSession({
			sessionId: "s3",
			inputPath: input,
			outputDir: join(root, "out"),
			decision: createMockPlaybackDecision({ mode: "transcode" }),
		});

		expect(captured).not.toContain("-ss");
	});

	test("seeks from the requested start time", async () => {
		const root = mkdtempSync(join(tmpdir(), "reelvault-transcode-args-"));
		const input = join(root, "input.mkv");
		writeFileSync(input, "not-a-real-media-file");
		let captured: string[] = [];
		stubFfmpegBuilder((args) => {
			captured = args;
		});

		await new TranscodeStrategy(config).startSession({
			sessionId: "s4",
			inputPath: input,
			outputDir: join(root, "out"),
			decision: createMockPlaybackDecision({ mode: "transcode" }),
			startTime: 30,
		});

		expect(captured[captured.indexOf("-ss") + 1]).toBe("30");
	});

	test("registers the encode-progress callback for a transcode", async () => {
		const root = mkdtempSync(join(tmpdir(), "reelvault-transcode-progress-"));
		const input = join(root, "input.mkv");
		writeFileSync(input, "not-a-real-media-file");
		stubFfmpegBuilder();

		await new TranscodeStrategy(config).startSession({
			sessionId: "s7",
			inputPath: input,
			outputDir: join(root, "out"),
			decision: createMockPlaybackDecision({ mode: "transcode" }),
		});

		expect(progressRegistrations).toBe(1);
	});
});

describe("transcode strategy thread budget", () => {
	test("omits -threads when neither stream is re-encoded", async () => {
		const root = mkdtempSync(join(tmpdir(), "reelvault-transcode-copy-"));
		const input = join(root, "input.mkv");
		writeFileSync(input, "not-a-real-media-file");
		let inputArgs: string[] = [];
		let output: string[] = [];
		stubFfmpegBuilder(
			(args) => {
				inputArgs = args;
			},
			(args) => {
				output = args;
			},
		);

		await new TranscodeStrategy(config).startSession({
			sessionId: "s5",
			inputPath: input,
			outputDir: join(root, "out"),
			decision: createMockPlaybackDecision({ mode: "transcode" }),
		});

		expect(inputArgs).not.toContain("-threads");
		expect(output).not.toContain("-threads");
	});

	test("caps the decoder with the same budget as the encoder", async () => {
		const root = mkdtempSync(join(tmpdir(), "reelvault-transcode-decode-"));
		const input = join(root, "input.mkv");
		writeFileSync(input, "not-a-real-media-file");
		spies.push(spyOn(systemResourcesService, "getFfmpegThreads").mockReturnValue(2));
		let inputArgs: string[] = [];
		stubFfmpegBuilder((args) => {
			inputArgs = args;
		});

		await new TranscodeStrategy(config).startSession({
			sessionId: "s8",
			inputPath: input,
			outputDir: join(root, "out"),
			decision: createMockPlaybackDecision({ mode: "transcode", videoTranscode: true }),
		});

		// Input options precede `-i`: the cap is an option of the decoder, not the encoder.
		expect(inputArgs[inputArgs.indexOf("-threads") + 1]).toBe("2");
	});

	test("keeps a pinned -threads budget when video is re-encoded", async () => {
		const root = mkdtempSync(join(tmpdir(), "reelvault-transcode-threads-"));
		const input = join(root, "input.mkv");
		writeFileSync(input, "not-a-real-media-file");
		spies.push(spyOn(systemResourcesService, "getFfmpegThreads").mockReturnValue(2));
		let output: string[] = [];
		stubFfmpegBuilder(undefined, (args) => {
			output = args;
		});

		await new TranscodeStrategy(config).startSession({
			sessionId: "s6",
			inputPath: input,
			outputDir: join(root, "out"),
			decision: createMockPlaybackDecision({ mode: "transcode", videoTranscode: true }),
		});

		expect(output.slice(0, 2)).toEqual(["-threads", "2"]);
	});
});

describe("transcode strategy input pacing", () => {
	// Run-ahead is unbounded without pacing: ffmpeg encodes the whole episode into
	// the temp dir as fast as the CPU allows. `-readrate 1` caps it at realtime and
	// the burst keeps the first playlist and seek starts fast.
	test("paces input reads to realtime after a bounded initial burst, before the seek", async () => {
		const root = mkdtempSync(join(tmpdir(), "reelvault-transcode-pacing-"));
		const input = join(root, "input.mkv");
		writeFileSync(input, "not-a-real-media-file");
		let inputArgs: string[] = [];
		stubFfmpegBuilder((args) => {
			inputArgs = args;
		});

		await new TranscodeStrategy(config).startSession({
			sessionId: "s9",
			inputPath: input,
			outputDir: join(root, "out"),
			decision: createMockPlaybackDecision({ mode: "transcode", videoTranscode: true }),
			startTime: 30,
		});

		const pacingIndex = inputArgs.indexOf("-readrate");
		expect(inputArgs.slice(pacingIndex, pacingIndex + 4)).toEqual(["-readrate", "1", "-readrate_initial_burst", "30"]);
		expect(pacingIndex).toBeLessThan(inputArgs.indexOf("-ss"));
	});

	// -readrate_initial_burst is FFmpeg 6.1+. On an older build the option is
	// rejected and the input never opens, so pacing is dropped entirely rather
	// than passing -readrate 1 alone (which would delay the first segment).
	test("omits pacing when the FFmpeg build predates the initial-burst option", async () => {
		initialBurstSupported = false;
		const root = mkdtempSync(join(tmpdir(), "reelvault-transcode-no-pacing-"));
		const input = join(root, "input.mkv");
		writeFileSync(input, "not-a-real-media-file");
		let inputArgs: string[] = [];
		stubFfmpegBuilder((args) => {
			inputArgs = args;
		});

		await new TranscodeStrategy(config).startSession({
			sessionId: "s10",
			inputPath: input,
			outputDir: join(root, "out"),
			decision: createMockPlaybackDecision({ mode: "transcode", videoTranscode: true }),
			startTime: 30,
		});

		expect(inputArgs).not.toContain("-readrate");
	});

	// The waiter targets two segments of cushion; at the maximum configured
	// segment duration (30 s) that is longer than the 30 s floor.
	test("grows the initial burst to the two-segment cushion when segments are long", async () => {
		const root = mkdtempSync(join(tmpdir(), "reelvault-transcode-long-segments-"));
		const input = join(root, "input.mkv");
		writeFileSync(input, "not-a-real-media-file");
		let inputArgs: string[] = [];
		stubFfmpegBuilder((args) => {
			inputArgs = args;
		});

		await new TranscodeStrategy({ ...config, hlsSegmentDuration: 30 }).startSession({
			sessionId: "s11",
			inputPath: input,
			outputDir: join(root, "out"),
			decision: createMockPlaybackDecision({ mode: "transcode", videoTranscode: true }),
		});

		expect(inputArgs[inputArgs.indexOf("-readrate_initial_burst") + 1]).toBe("60");
	});
});
