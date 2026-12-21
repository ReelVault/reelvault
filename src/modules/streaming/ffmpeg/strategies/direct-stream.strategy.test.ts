import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";

import type { TranscodeConfig } from "@reelvault/sdk/common";
import { spawn } from "bun";

import { FFmpegBuilder } from "@/integrations/ffmpeg/args/ffmpeg.builder";
import { ffMpegService } from "@/integrations/ffmpeg/ffmpeg.service";
import type { ProbeBudget } from "@/integrations/ffprobe/ffprobe.types";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../../tests/helpers/module-mock.helper";
import { createMockPlaybackDecision } from "../../../../../tests/helpers/streaming.helper";
import { DirectStreamStrategy } from "./direct-stream.strategy";

// What the probed FFmpeg build supports is decided by the test, not the host binary.
let initialBurstSupported = true;
mockModuleWithRealExports("@/integrations/ffmpeg/capabilities/ffmpeg.capabilities", {
	supportsReadrateInitialBurst: () => initialBurstSupported,
});

afterEach(() => {
	initialBurstSupported = true;
});

afterAll(() => {
	restoreModuleMocks();
});

const config: TranscodeConfig = {
	maxSessions: 2,
	inactivityTimeout: 60_000,
	cleanupInterval: 60_000,
	tempRootDir: "/tmp/reelvault-strategies",
	hlsSegmentDuration: 4,
};

/** The value that follows a flag in an argument list. */
function valueAfter(args: string[], flag: string): string | undefined {
	const index = args.indexOf(flag);

	return index === -1 ? undefined : args[index + 1];
}

describe("direct-stream strategy", () => {
	test("refuses to start without an input file", async () => {
		const strategy = new DirectStreamStrategy(config);

		await expect(
			strategy.startSession({
				sessionId: "s1",
				inputPath: "/nonexistent/input.mkv",
				outputDir: "/tmp/reelvault-strategies/s1",
				decision: createMockPlaybackDecision({ mode: "direct-stream" }),
				startTime: 0,
			}),
		).rejects.toMatchObject({ category: "not_found", code: "media_file.missing" });
	});
});

describe("direct-stream strategy output paths", () => {
	const spies: Array<{ mockRestore: () => void }> = [];

	afterEach(() => {
		for (const spy of spies) spy.mockRestore();

		spies.length = 0;
	});

	test("writes the playlist and segment paths with forward slashes, which FFmpeg needs to place the init segment beside the playlist", async () => {
		const root = mkdtempSync(join(tmpdir(), "reelvault-direct-stream-"));
		const inputPath = join(root, "input.mkv");
		writeFileSync(inputPath, "");

		let playlistPath = "";
		let outputArgs: string[] = [];
		const fakeProcess = spawn({ cmd: [process.execPath, "-e", "process.exit(0)"], stdout: "ignore", stderr: "pipe" });

		class FakeBuilder extends FFmpegBuilder {
			override input() {
				return this;
			}
			override outputArgs(args: string[]) {
				outputArgs = args;

				return this;
			}
			override withOperationLog() {
				return this;
			}
			override purpose() {
				return this;
			}
			override label() {
				return this;
			}
			override onError() {
				return this;
			}
			override onProgress() {
				return this;
			}
			override onExit() {
				return this;
			}
			override run(outputPath: string) {
				playlistPath = outputPath;

				return fakeProcess;
			}
		}

		spies.push(spyOn(ffMpegService, "create").mockReturnValue(new FakeBuilder()));

		try {
			const outputDir = String.raw`C:\Users\me\AppData\Local\ReelVault\data\transcodes\s1`;
			// Only the host's own separators are normalized: a backslash is a
			// POSIX file-name character, a separator only on Windows.
			const expectedDir = sep === "\\" ? "C:/Users/me/AppData/Local/ReelVault/data/transcodes/s1" : outputDir;
			const strategy = new DirectStreamStrategy(config);

			await strategy.startSession({
				sessionId: "s1",
				inputPath,
				outputDir,
				decision: createMockPlaybackDecision({ mode: "direct-stream" }),
				startTime: 0,
			});

			expect(playlistPath).toBe(`${expectedDir}/playlist.m3u8`);
			expect(valueAfter(outputArgs, "-hls_segment_filename")).toBe(`${expectedDir}/seg_%d.m4s`);
		} finally {
			await fakeProcess.exited;
			removeTreeSync(root);
		}
	});
});

describe("direct-stream strategy input args", () => {
	const spies: Array<{ mockRestore: () => void }> = [];

	afterEach(() => {
		for (const spy of spies) spy.mockRestore();

		spies.length = 0;
	});

	let progressRegistrations = 0;
	let statsDisabled = 0;

	async function captureInputArgs(
		overrides: { startTime?: number | undefined; formatName?: string | undefined; probeBudget?: ProbeBudget | undefined } = {},
	): Promise<string[]> {
		const root = mkdtempSync(join(tmpdir(), "reelvault-direct-args-"));
		const inputPath = join(root, "input.mkv");
		writeFileSync(inputPath, "");
		let inputArgs: string[] = [];
		progressRegistrations = 0;
		statsDisabled = 0;
		const fakeProcess = spawn({ cmd: [process.execPath, "-e", "process.exit(0)"], stdout: "ignore", stderr: "pipe" });

		class CapturingBuilder extends FFmpegBuilder {
			override inputArgs(args: string[]) {
				inputArgs = args;

				return this;
			}
			override input() {
				return this;
			}
			override outputArgs() {
				return this;
			}
			override withOperationLog() {
				return this;
			}
			override purpose() {
				return this;
			}
			override label() {
				return this;
			}
			override onError() {
				return this;
			}
			override onProgress() {
				progressRegistrations += 1;

				return this;
			}
			override withoutStats() {
				statsDisabled += 1;

				return this;
			}
			override onExit() {
				return this;
			}
			override run() {
				return fakeProcess;
			}
		}
		spies.push(spyOn(ffMpegService, "create").mockReturnValue(new CapturingBuilder()));

		try {
			await new DirectStreamStrategy(config).startSession({
				sessionId: "s1",
				inputPath,
				outputDir: join(root, "out"),
				decision: createMockPlaybackDecision({
					mode: "direct-stream",
					...(overrides.formatName === undefined ? {} : { formatName: overrides.formatName }),
				}),
				...(overrides.startTime === undefined ? {} : { startTime: overrides.startTime }),
				...(overrides.probeBudget === undefined ? {} : { probeBudget: overrides.probeBudget }),
			});

			return inputArgs;
		} finally {
			await fakeProcess.exited;
			removeTreeSync(root);
		}
	}

	test("generates missing PTS and omits the input seek at the default start time", async () => {
		const args = await captureInputArgs();
		const genptsIndex = args.indexOf("+genpts");

		expect(args[genptsIndex - 1]).toBe("-fflags");
		expect(args).not.toContain("-ss");
	});

	test("adds a fast input seek only when starting after zero", async () => {
		const args = await captureInputArgs({ startTime: 30 });
		const seekIndex = args.indexOf("-ss");

		expect(args[seekIndex + 1]).toBe("30");
		expect(args[seekIndex + 2]).toBe("-noaccurate_seek");
	});

	// A `-c copy` remux of a 21-minute episode finishes in under a second, so
	// without pacing the whole file lands in the temp dir before playback starts.
	test("paces the remux to realtime after a bounded initial burst, before the seek", async () => {
		const args = await captureInputArgs({ startTime: 30 });
		const pacingIndex = args.indexOf("-readrate");

		expect(args.slice(pacingIndex, pacingIndex + 4)).toEqual(["-readrate", "1", "-readrate_initial_burst", "30"]);
		expect(pacingIndex).toBeLessThan(args.indexOf("-ss"));
	});

	test("uses FULL probe budgets when a retry supplies them instead of the container tier", async () => {
		const args = await captureInputArgs({
			formatName: "mov,mp4,m4a,3gp,3g2,mj2",
			probeBudget: { analyzeduration: "50M", probesize: "100M" },
		});

		expect(valueAfter(args, "-analyzeduration")).toBe("50M");
		expect(valueAfter(args, "-probesize")).toBe("100M");
	});

	test("registers no encode-progress callback and disables stats for a copy-only remux", async () => {
		await captureInputArgs();

		expect(progressRegistrations).toBe(0);
		expect(statsDisabled).toBe(1);
	});
});
