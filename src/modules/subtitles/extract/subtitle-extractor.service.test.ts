import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sleep } from "bun";
import { systemResourcesService } from "@/config/system-resources.service";
import { CancellationError } from "@/utils/async/cancellation.utils";
import { removeTree } from "@/utils/filesystem/directory.utils";
import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { waitFor } from "../../../../tests/helpers/wait.helper";
import { SubtitleExtractorService } from "./subtitle-extractor.service";

const WEBVTT_BODY = "WEBVTT\n\n00:00:00.000 --> 00:00:01.000 t\n\nhello";

interface HarnessOptions {
	mediaFileExists?: (path: string) => Promise<boolean>;
	runFfmpeg?: (args: string[], signal?: AbortSignal) => Promise<{ exitCode: number | null; stderr: string }>;
	maxOutputBytesPerStream?: number;
	maxOutputBytesPerFile?: number;
}

let subtitlesDir = "";

beforeEach(async () => {
	subtitlesDir = await mkdtemp(join(tmpdir(), "reelvault-subtitle-extractor-"));
});

afterEach(async () => {
	await removeTree(subtitlesDir);
});

/** FFmpeg is the process boundary: by default it writes a WebVTT body to the temp path it was given. */
function writeWebVttToLastArg(args: string[]): Promise<void> {
	const outputPath = args.at(-1);
	if (!outputPath) return Promise.resolve();

	return writeFile(outputPath, WEBVTT_BODY, "utf8");
}

/** Writes a distinct body to each `-f webvtt` output of a multi-track invocation. */
async function writeWebVttOutputs(args: string[], bodies: ReadonlyArray<string | undefined>): Promise<void> {
	const outputs: string[] = [];
	for (let index = 0; index + 2 < args.length; index++) {
		if (args[index] === "-f" && args[index + 1] === "webvtt") {
			const outputPath = args[index + 2];
			if (outputPath) outputs.push(outputPath);
		}
	}

	// An undefined body models a stream ffmpeg could not write.
	await Promise.all(
		outputs.map(async (outputPath, index) => {
			const body = bodies[index];
			if (body === undefined) return;

			await writeFile(outputPath, body, "utf8");
		}),
	);
}

/** Holds a fake FFmpeg run open until the extraction signal aborts it, as the real runner does. */
function waitUntilAborted(signal: AbortSignal | undefined): Promise<void> {
	return new Promise((resolve) => {
		if (signal?.aborted) {
			resolve();
			return;
		}

		signal?.addEventListener("abort", () => resolve(), { once: true });
	});
}

function createExtractor(options: HarnessOptions = {}) {
	const ffmpegCalls: string[][] = [];
	const extractor = new SubtitleExtractorService({
		runFfmpeg: async (args, signal) => {
			ffmpegCalls.push(args);
			if (options.runFfmpeg) return await options.runFfmpeg(args, signal);

			await writeWebVttToLastArg(args);

			return { exitCode: 0, stderr: "" };
		},
		mediaFileExists: options.mediaFileExists ?? (async () => true),
		subtitlesPath: () => subtitlesDir,
		getConcurrency: () => 2,
		maxOutputBytesPerStream: options.maxOutputBytesPerStream,
		maxOutputBytesPerFile: options.maxOutputBytesPerFile,
	});

	return { extractor, ffmpegCalls };
}

async function tmpLeftovers(): Promise<string[]> {
	return (await readdir(subtitlesDir)).filter((name) => name.endsWith(".tmp"));
}

describe("SubtitleExtractorService requests that never reach FFmpeg", () => {
	test("returns null for invalid stream indexes without spawning FFmpeg", async () => {
		const { extractor, ffmpegCalls } = createExtractor();

		expect(await extractor.extractToVtt("sub-idx", "/media/movie.mkv", -1)).toBeNull();
		expect(await extractor.extractToVtt("sub-idx", "/media/movie.mkv", null)).toBeNull();
		expect(ffmpegCalls).toHaveLength(0);
	});

	test("returns null when the media file does not exist", async () => {
		const { extractor, ffmpegCalls } = createExtractor({ mediaFileExists: async () => false });

		expect(await extractor.extractToVtt("sub-media", "/media/gone.mkv", 2)).toBeNull();
		expect(ffmpegCalls).toHaveLength(0);
	});

	test("an already-aborted request rejects with the worker cancellation", async () => {
		const { extractor, ffmpegCalls } = createExtractor();
		const controller = new AbortController();
		controller.abort();

		await expect(extractor.extractToVtt("sub-abort", "/media/movie.mkv", 2, controller.signal)).rejects.toBeInstanceOf(CancellationError);
		expect(ffmpegCalls).toHaveLength(0);
	});

	test("forwards caller cancellation to ffmpeg so an aborted extraction stops the spawn", async () => {
		const controller = new AbortController();
		let ffmpegSignal: AbortSignal | undefined;
		const { extractor } = createExtractor({
			runFfmpeg: (_args, signal) => {
				ffmpegSignal = signal;
				controller.abort();

				return Promise.resolve({ exitCode: 1, stderr: "aborted" });
			},
		});

		await extractor.extractToVtt("sub-signal", "/media/movie.mkv", 2, controller.signal);

		expect(ffmpegSignal?.aborted).toBe(true);
	});

	test("serves an already extracted VTT from the cache without spawning FFmpeg", async () => {
		await writeFile(join(subtitlesDir, "sub-cached.vtt"), WEBVTT_BODY, "utf8");
		const { extractor, ffmpegCalls } = createExtractor();

		const result = await extractor.extractToVtt("sub-cached", "/media/movie.mkv", 2);
		if (!result) throw new Error("Cached VTT should be served");

		expect(result.contentType).toBe("text/vtt");
		expect(await result.file.text()).toBe(WEBVTT_BODY);
		expect(ffmpegCalls).toHaveLength(0);
	});
});

describe("SubtitleExtractorService FFmpeg extraction", () => {
	test("extracts through FFmpeg, atomically caches the VTT and cleans the temp file", async () => {
		const { extractor, ffmpegCalls } = createExtractor();

		const result = await extractor.extractToVtt("sub-ok", "/media/movie.mkv", 2);
		if (!result) throw new Error("Extraction should have succeeded");

		expect(result.contentType).toBe("text/vtt");
		expect(await result.file.text()).toBe(WEBVTT_BODY);
		expect(ffmpegCalls).toHaveLength(1);

		const ffmpegArgs = ffmpegCalls[0];
		if (!ffmpegArgs) throw new Error("FFmpeg argv should be captured");

		expect(ffmpegArgs.slice(0, 16)).toEqual([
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
			"-i",
			"/media/movie.mkv",
			"-map",
			"0:2",
			"-f",
			"webvtt",
		]);
		expect(ffmpegArgs).toHaveLength(17);

		const tempArg = ffmpegArgs.at(-1);
		expect(tempArg).toStartWith(join(subtitlesDir, "sub-ok.vtt"));
		expect(tempArg).toEndWith(".tmp");

		expect(await readFile(join(subtitlesDir, "sub-ok.vtt"), "utf8")).toBe(WEBVTT_BODY);
		expect(await tmpLeftovers()).toEqual([]);
	});

	test("returns null and cleans the temp file when FFmpeg fails", async () => {
		const { extractor, ffmpegCalls } = createExtractor({
			runFfmpeg: async () => ({ exitCode: 1, stderr: "mock ffmpeg failure" }),
		});

		const result = await extractor.extractToVtt("sub-fail", "/media/movie.mkv", 2);

		expect(result).toBeNull();
		expect(ffmpegCalls).toHaveLength(1);
		expect(await tmpLeftovers()).toEqual([]);
	});

	test("returns null when FFmpeg succeeds but produces no output file", async () => {
		const { extractor } = createExtractor({ runFfmpeg: async () => ({ exitCode: 0, stderr: "" }) });

		expect(await extractor.extractToVtt("sub-empty", "/media/movie.mkv", 2)).toBeNull();
		expect(await tmpLeftovers()).toEqual([]);
	});
});

describe("SubtitleExtractorService batched extraction", () => {
	test("extracts three tracks of one file in one spawn with the right bytes per cache path", async () => {
		const bodies = ["WEBVTT\n\nfirst", "WEBVTT\n\nsecond", "WEBVTT\n\nthird"];
		const { extractor, ffmpegCalls } = createExtractor({
			runFfmpeg: async (args) => {
				await writeWebVttOutputs(args, bodies);

				return { exitCode: 0, stderr: "" };
			},
		});

		const results = await extractor.extractBatchToVtt("/media/movie.mkv", [
			{ subtitleId: "track-a", streamIndex: 2 },
			{ subtitleId: "track-b", streamIndex: 5 },
			{ subtitleId: "track-c", streamIndex: 7 },
		]);

		expect(ffmpegCalls).toHaveLength(1);
		const args = ffmpegCalls[0];
		if (!args) throw new Error("FFmpeg argv should be captured");
		expect(args.filter((arg) => arg === "-map")).toHaveLength(3);
		expect(args.filter((arg) => arg === "webvtt")).toHaveLength(3);
		expect(args).toContain("0:2");
		expect(args).toContain("0:5");
		expect(args).toContain("0:7");

		expect(results.map((result) => result.status)).toEqual(["extracted", "extracted", "extracted"]);
		expect(await readFile(join(subtitlesDir, "track-a.vtt"), "utf8")).toBe("WEBVTT\n\nfirst");
		expect(await readFile(join(subtitlesDir, "track-b.vtt"), "utf8")).toBe("WEBVTT\n\nsecond");
		expect(await readFile(join(subtitlesDir, "track-c.vtt"), "utf8")).toBe("WEBVTT\n\nthird");
		expect(await tmpLeftovers()).toEqual([]);
	});

	test("a failed output is reported for its track without dropping the others", async () => {
		const bodies = ["WEBVTT\n\nfirst", undefined, "WEBVTT\n\nthird"];
		const { extractor, ffmpegCalls } = createExtractor({
			runFfmpeg: async (args) => {
				await writeWebVttOutputs(args, bodies);

				return { exitCode: 1, stderr: "stream 5 failed" };
			},
		});

		const results = await extractor.extractBatchToVtt("/media/movie.mkv", [
			{ subtitleId: "good-a", streamIndex: 2 },
			{ subtitleId: "bad", streamIndex: 5 },
			{ subtitleId: "good-c", streamIndex: 7 },
		]);

		expect(ffmpegCalls).toHaveLength(1);
		expect(results.map(({ subtitleId, status, content }) => ({ subtitleId, status, hasContent: content !== null }))).toEqual([
			{ subtitleId: "good-a", status: "extracted", hasContent: true },
			{ subtitleId: "bad", status: "failed", hasContent: false },
			{ subtitleId: "good-c", status: "extracted", hasContent: true },
		]);
		expect(await readFile(join(subtitlesDir, "good-a.vtt"), "utf8")).toBe("WEBVTT\n\nfirst");
		expect(await readFile(join(subtitlesDir, "good-c.vtt"), "utf8")).toBe("WEBVTT\n\nthird");
		expect(await readdir(subtitlesDir)).not.toContain("bad.vtt");
		expect(await tmpLeftovers()).toEqual([]);
	});
});

describe("SubtitleExtractorService output limits", () => {
	test("aborts the run and deletes the partial file when one stream crosses the per-stream cap", async () => {
		let ffmpegSignal: AbortSignal | undefined;
		const { extractor } = createExtractor({
			maxOutputBytesPerStream: 1024,
			maxOutputBytesPerFile: 4096,
			runFfmpeg: async (args, signal) => {
				ffmpegSignal = signal;
				await writeWebVttOutputs(args, ["x".repeat(1500)]);
				await waitUntilAborted(signal);

				// The real runner throws on abort instead of returning an exit code.
				throw new CancellationError();
			},
		});

		const results = await extractor.extractBatchToVtt("/media/movie.mkv", [{ subtitleId: "oversized", streamIndex: 2 }]);

		expect(ffmpegSignal?.aborted).toBe(true);
		expect(
			results.map(({ subtitleId, status, reason, content }) => ({
				subtitleId,
				status,
				reason: reason ?? null,
				hasContent: content !== null,
			})),
		).toEqual([{ subtitleId: "oversized", status: "failed", reason: "output_limit_exceeded", hasContent: false }]);
		expect(await readdir(subtitlesDir)).toEqual([]);
	});

	test("aborts the run and deletes every partial file when the batch crosses the per-file cap", async () => {
		let ffmpegSignal: AbortSignal | undefined;
		const { extractor } = createExtractor({
			maxOutputBytesPerStream: 1024,
			maxOutputBytesPerFile: 1500,
			runFfmpeg: async (args, signal) => {
				ffmpegSignal = signal;
				await writeWebVttOutputs(args, ["x".repeat(900), "y".repeat(900)]);
				await waitUntilAborted(signal);

				return { exitCode: 1, stderr: "aborted" };
			},
		});

		const results = await extractor.extractBatchToVtt("/media/movie.mkv", [
			{ subtitleId: "first", streamIndex: 2 },
			{ subtitleId: "second", streamIndex: 5 },
		]);

		expect(ffmpegSignal?.aborted).toBe(true);
		expect(
			results.map(({ subtitleId, status, reason, content }) => ({
				subtitleId,
				status,
				reason: reason ?? null,
				hasContent: content !== null,
			})),
		).toEqual([
			{ subtitleId: "first", status: "failed", reason: "total_output_limit_exceeded", hasContent: false },
			{ subtitleId: "second", status: "failed", reason: "total_output_limit_exceeded", hasContent: false },
		]);
		expect(await readdir(subtitlesDir)).toEqual([]);
	});

	test("refuses a finished rendition over the per-stream cap and keeps the rendition under it", async () => {
		const { extractor } = createExtractor({
			maxOutputBytesPerStream: 1024,
			maxOutputBytesPerFile: 4096,
			runFfmpeg: async (args) => {
				await writeWebVttOutputs(args, ["x".repeat(1500), "WEBVTT\n\nkept"]);

				return { exitCode: 0, stderr: "" };
			},
		});

		const results = await extractor.extractBatchToVtt("/media/movie.mkv", [
			{ subtitleId: "oversized", streamIndex: 2 },
			{ subtitleId: "kept", streamIndex: 5 },
		]);

		expect(
			results.map(({ subtitleId, status, reason, content }) => ({
				subtitleId,
				status,
				reason: reason ?? null,
				hasContent: content !== null,
			})),
		).toEqual([
			{ subtitleId: "oversized", status: "failed", reason: "output_limit_exceeded", hasContent: false },
			{ subtitleId: "kept", status: "extracted", reason: null, hasContent: true },
		]);
		expect(await readdir(subtitlesDir)).toEqual(["kept.vtt"]);
		expect(await readFile(join(subtitlesDir, "kept.vtt"), "utf8")).toBe("WEBVTT\n\nkept");
	});

	test("refuses finished renditions beyond the per-file budget and keeps later renditions that fit", async () => {
		const { extractor } = createExtractor({
			maxOutputBytesPerStream: 1024,
			maxOutputBytesPerFile: 1500,
			runFfmpeg: async (args) => {
				await writeWebVttOutputs(args, ["x".repeat(900), "y".repeat(900), "WEBVTT\n\nthird"]);

				return { exitCode: 0, stderr: "" };
			},
		});

		const results = await extractor.extractBatchToVtt("/media/movie.mkv", [
			{ subtitleId: "first", streamIndex: 2 },
			{ subtitleId: "second", streamIndex: 5 },
			{ subtitleId: "third", streamIndex: 7 },
		]);

		expect(
			results.map(({ subtitleId, status, reason, content }) => ({
				subtitleId,
				status,
				reason: reason ?? null,
				hasContent: content !== null,
			})),
		).toEqual([
			{ subtitleId: "first", status: "extracted", reason: null, hasContent: true },
			{ subtitleId: "second", status: "failed", reason: "total_output_limit_exceeded", hasContent: false },
			{ subtitleId: "third", status: "extracted", reason: null, hasContent: true },
		]);
		expect((await readdir(subtitlesDir)).toSorted()).toEqual(["first.vtt", "third.vtt"]);
	});
});

describe("SubtitleExtractorService in-flight sharing", () => {
	test("deduplicates concurrent extractions of the same subtitle into one FFmpeg run", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { extractor, ffmpegCalls } = createExtractor({
			runFfmpeg: async (args) => {
				await gate;
				await writeWebVttToLastArg(args);

				return { exitCode: 0, stderr: "" };
			},
		});

		const first = extractor.extractToVtt("sub-dedupe", "/media/movie.mkv", 2);
		await waitFor(() => ffmpegCalls.length > 0);
		const second = extractor.extractToVtt("sub-dedupe", "/media/movie.mkv", 2);
		release();

		const firstResult = await first;
		const secondResult = await second;
		if (!(firstResult && secondResult)) throw new Error("Both callers should receive the extraction result");

		expect(await firstResult.file.text()).toBe(WEBVTT_BODY);
		expect(await secondResult.file.text()).toBe(WEBVTT_BODY);
		expect(ffmpegCalls).toHaveLength(1);
	});

	test("waitForInFlight resolves only after the shared extraction settles", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { extractor, ffmpegCalls } = createExtractor({
			runFfmpeg: async (args) => {
				await gate;
				await writeWebVttToLastArg(args);

				return { exitCode: 0, stderr: "" };
			},
		});

		const extraction = extractor.extractToVtt("sub-wait", "/media/movie.mkv", 2);
		await waitFor(() => ffmpegCalls.length > 0);

		let settled = false;
		const waiting = extractor.waitForInFlight("sub-wait").then(() => {
			settled = true;
		});
		await sleep(5);
		expect(settled).toBeFalse();

		release();
		await waiting;

		const result = await extraction;
		if (!result) throw new Error("Extraction should have succeeded");

		expect(await result.file.text()).toBe(WEBVTT_BODY);
	});

	test("waitForInFlight resolves without throwing once a failing extraction settles", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { extractor, ffmpegCalls } = createExtractor({
			runFfmpeg: async () => {
				await gate;

				return { exitCode: 1, stderr: "boom" };
			},
		});

		const extraction = extractor.extractToVtt("sub-wait-fail", "/media/movie.mkv", 2);
		await waitFor(() => ffmpegCalls.length > 0);
		const waiting = extractor.waitForInFlight("sub-wait-fail");
		release();
		await waiting;

		expect(await extraction).toBeNull();
	});

	test("waitForInFlight resolves immediately when nothing is in flight", async () => {
		const { extractor } = createExtractor();

		await expect(extractor.waitForInFlight("unknown")).resolves.toBeUndefined();
	});

	test("waitForInFlight gives up at the coordination deadline instead of hanging a delete forever", async () => {
		const { extractor, ffmpegCalls } = createExtractor({
			runFfmpeg: async () =>
				await new Promise<never>(() => {
					// A real FFmpeg run that never settles; the test only exercises the deadline.
				}),
		});

		// The extraction is left pending on purpose: the deadline, not the FFmpeg
		// process, is the behavior under test.
		extractor.extractToVtt("sub-hung", "/media/movie.mkv", 2).catch(() => {
			// The extraction is intentionally left pending; this only prevents an
			// unhandled rejection if the service ever settles it.
		});
		await waitFor(() => ffmpegCalls.length > 0);

		const scaledTimeout = stubMethod(systemResourcesService, "scaledTimeoutMs", () => 20);
		try {
			await expect(extractor.waitForInFlight("sub-hung")).resolves.toBeUndefined();
		} finally {
			scaledTimeout.restore();
		}
	});
});
