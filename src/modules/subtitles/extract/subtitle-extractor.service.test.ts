import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { sleep } from "bun";

import type { SubtitleStorageMode } from "@/config/definitions/streaming.definitions";
import { systemResourcesService } from "@/config/system-resources.service";
import {
	resolveSubtitleDirectory,
	SUBTITLE_MANIFEST_FILE,
	subtitleSidecarDirectory,
	subtitleVttPathFor,
} from "@/modules/subtitles/files/subtitle-storage.utils";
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
	vttPath?: (mediaFilePath: string, subtitleId: string) => Promise<string>;
	resolveStorageMode?: (mediaFilePath: string) => Promise<SubtitleStorageMode>;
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
		vttPath: options.vttPath,
		resolveStorageMode: options.resolveStorageMode,
	});

	return { extractor, ffmpegCalls };
}

async function tmpLeftovers(): Promise<string[]> {
	return (await readdir(subtitlesDir)).filter((name) => name.endsWith(".tmp"));
}

interface FreshRenditionOutcome {
	dirListing: string[];
	ffmpegCallCount: number;
	manifestRenditions: Array<{ fileName: string; streamIndex: number; subtitleId: string }>;
	statuses: string[];
	storedBody: string;
}

/** Extracts one rendition into the global cache of a real media file, optionally seeding its manifest directory first. */
async function extractFreshRendition(options: {
	bodyText: string;
	mediaFileName: string;
	seedManifestDirectory?: (globalDirectory: string) => Promise<void>;
	subtitleId: string;
}): Promise<FreshRenditionOutcome> {
	const mediaPath = join(subtitlesDir, options.mediaFileName);
	await writeFile(mediaPath, "seed-source", "utf8");
	const globalDirectory = resolveSubtitleDirectory("global", mediaPath);
	await options.seedManifestDirectory?.(globalDirectory);
	const { extractor, ffmpegCalls } = createExtractor({
		resolveStorageMode: () => Promise.resolve("global"),
		runFfmpeg: async (args) => {
			await writeWebVttOutputs(args, [options.bodyText]);

			return { exitCode: 0, stderr: "" };
		},
	});

	try {
		const results = await extractor.extractBatchToVtt(mediaPath, [{ subtitleId: options.subtitleId, streamIndex: 2 }]);
		const manifest = JSON.parse(await readFile(join(globalDirectory, SUBTITLE_MANIFEST_FILE), "utf8")) as {
			renditions: FreshRenditionOutcome["manifestRenditions"];
		};

		return {
			dirListing: (await readdir(globalDirectory)).toSorted(),
			ffmpegCallCount: ffmpegCalls.length,
			manifestRenditions: manifest.renditions,
			statuses: results.map((result) => result.status),
			storedBody: await readFile(join(globalDirectory, `${options.subtitleId}.vtt`), "utf8"),
		};
	} finally {
		await removeTree(globalDirectory);
	}
}

describe("SubtitleExtractorService requests that never reach FFmpeg", () => {
	test("returns null for invalid stream indexes without spawning FFmpeg", async () => {
		const { extractor, ffmpegCalls } = createExtractor();

		expect(await extractor.extractToVtt("sub-idx", "/media/movie.mkv", -1)).toBeNull();
		expect(await extractor.extractToVtt("sub-idx", "/media/movie.mkv", null)).toBeNull();
		expect(ffmpegCalls).toHaveLength(0);
	});

	test("returns an empty result for a zero-track batch without spawning FFmpeg", async () => {
		const { extractor, ffmpegCalls } = createExtractor();

		expect(await extractor.extractBatchToVtt("/media/movie.mkv", [])).toEqual([]);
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

	test("a cancelled extraction warns instead of logging an error and still fails the track", async () => {
		const controller = new AbortController();
		let markStarted!: () => void;
		const started = new Promise<void>((resolve) => {
			markStarted = resolve;
		});
		const { extractor } = createExtractor({
			runFfmpeg: async (_args, signal) => {
				markStarted();
				await waitUntilAborted(signal);

				throw new CancellationError();
			},
		});
		const errorLog = stubMethod(extractor.logger, "error", () => undefined);
		const warnLog = stubMethod(extractor.logger, "warn", () => undefined);

		try {
			const pending = extractor.extractBatchToVtt("/media/movie.mkv", [{ subtitleId: "sub-cancelled", streamIndex: 2 }], controller.signal);
			await started;
			controller.abort();
			const results = await pending;

			expect(results.map(({ subtitleId, status }) => ({ subtitleId, status }))).toEqual([
				{ subtitleId: "sub-cancelled", status: "failed" },
			]);
			expect(errorLog.calls).toEqual([]);
			expect(warnLog.calls.map((call) => call[0])).toEqual(["Batched subtitle extraction cancelled"]);
		} finally {
			errorLog.restore();
			warnLog.restore();
		}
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

		expect(ffmpegArgs.slice(0, 18)).toEqual([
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
		]);
		expect(ffmpegArgs).toHaveLength(19);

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

	test("keeps an empty output out of the cache and extracts again on the next request", async () => {
		const { extractor, ffmpegCalls } = createExtractor({
			runFfmpeg: async (args) => {
				const outputPath = args.at(-1);
				if (outputPath) await writeFile(outputPath, "", "utf8");

				return { exitCode: 0, stderr: "" };
			},
		});

		expect(await extractor.extractToVtt("sub-empty-file", "/media/movie.mkv", 2)).toBeNull();
		expect(await readdir(subtitlesDir)).not.toContain("sub-empty-file.vtt");
		expect(await extractor.extractToVtt("sub-empty-file", "/media/movie.mkv", 2)).toBeNull();
		expect(ffmpegCalls).toHaveLength(2);
		expect(await tmpLeftovers()).toEqual([]);
	});

	test("keeps a non-WebVTT output out of the cache", async () => {
		const { extractor } = createExtractor({
			runFfmpeg: async (args) => {
				const outputPath = args.at(-1);
				if (outputPath) await writeFile(outputPath, "not a subtitle track", "utf8");

				return { exitCode: 0, stderr: "" };
			},
		});

		expect(await extractor.extractToVtt("sub-garbage", "/media/movie.mkv", 2)).toBeNull();
		expect(await readdir(subtitlesDir)).not.toContain("sub-garbage.vtt");
		expect(await tmpLeftovers()).toEqual([]);
	});

	test("refuses a non-integer stream index without spawning FFmpeg", async () => {
		const { extractor, ffmpegCalls } = createExtractor();

		expect(await extractor.extractToVtt("sub-nan", "/media/movie.mkv", Number.NaN)).toBeNull();
		expect(await extractor.extractToVtt("sub-infinity", "/media/movie.mkv", Number.POSITIVE_INFINITY)).toBeNull();
		expect(await extractor.extractToVtt("sub-fraction", "/media/movie.mkv", 1.5)).toBeNull();
		expect(ffmpegCalls).toHaveLength(0);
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
});

describe("SubtitleExtractorService larger batches", () => {
	test("extracts eight tracks of one file in one spawn with the right bytes per cache path", async () => {
		const bodies = [
			"WEBVTT\n\neight-0",
			"WEBVTT\n\neight-1",
			"WEBVTT\n\neight-2",
			"WEBVTT\n\neight-3",
			"WEBVTT\n\neight-4",
			"WEBVTT\n\neight-5",
			"WEBVTT\n\neight-6",
			"WEBVTT\n\neight-7",
		];
		const { extractor, ffmpegCalls } = createExtractor({
			runFfmpeg: async (args) => {
				await writeWebVttOutputs(args, bodies);

				return { exitCode: 0, stderr: "" };
			},
		});
		const tracks = bodies.map((_, index) => ({ subtitleId: `eight-${index}`, streamIndex: index + 2 }));

		const results = await extractor.extractBatchToVtt("/media/movie.mkv", tracks);

		expect(ffmpegCalls).toHaveLength(1);
		const args = ffmpegCalls[0];
		if (!args) throw new Error("FFmpeg argv should be captured");
		expect(args.filter((arg) => arg === "-map")).toHaveLength(8);
		expect(results.map((result) => result.status)).toEqual([
			"extracted",
			"extracted",
			"extracted",
			"extracted",
			"extracted",
			"extracted",
			"extracted",
			"extracted",
		]);
		for (const [index, bodyText] of bodies.entries()) {
			expect(await readFile(join(subtitlesDir, `eight-${index}.vtt`), "utf8")).toBe(bodyText);
		}
		expect(await tmpLeftovers()).toEqual([]);
	});

	test("serves the cached track beside fresh tracks in one batch without spawning FFmpeg for it", async () => {
		await writeFile(join(subtitlesDir, "mixed-cached.vtt"), "WEBVTT\n\ncached-body", "utf8");
		const { extractor, ffmpegCalls } = createExtractor({
			runFfmpeg: async (args) => {
				await writeWebVttOutputs(args, ["WEBVTT\n\nfresh-body"]);

				return { exitCode: 0, stderr: "" };
			},
		});

		const results = await extractor.extractBatchToVtt("/media/movie.mkv", [
			{ subtitleId: "mixed-cached", streamIndex: 2 },
			{ subtitleId: "mixed-fresh", streamIndex: 3 },
		]);

		expect(results.map((result) => result.status)).toEqual(["extracted", "extracted"]);
		expect(await readFile(join(subtitlesDir, "mixed-cached.vtt"), "utf8")).toBe("WEBVTT\n\ncached-body");
		expect(await readFile(join(subtitlesDir, "mixed-fresh.vtt"), "utf8")).toBe("WEBVTT\n\nfresh-body");
		expect(ffmpegCalls).toHaveLength(1);
		const args = ffmpegCalls[0];
		if (!args) throw new Error("FFmpeg argv should be captured");
		expect(args.filter((arg) => arg === "-map")).toHaveLength(1);
		expect(args).toContain("0:3");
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

	test("a non-integer stream index in a batch fails only its track", async () => {
		const { extractor, ffmpegCalls } = createExtractor();

		const results = await extractor.extractBatchToVtt("/media/movie.mkv", [
			{ subtitleId: "track-nan", streamIndex: Number.NaN },
			{ subtitleId: "track-good", streamIndex: 3 },
		]);

		expect(results.map(({ subtitleId, status }) => ({ subtitleId, status }))).toEqual([
			{ subtitleId: "track-nan", status: "failed" },
			{ subtitleId: "track-good", status: "extracted" },
		]);
		const args = ffmpegCalls[0];
		if (!args) throw new Error("FFmpeg argv should be captured");
		expect(args).toContain("0:3");
		expect(args.join(" ")).not.toContain("NaN");
		expect(await readFile(join(subtitlesDir, "track-good.vtt"), "utf8")).toBe(WEBVTT_BODY);
		expect(await tmpLeftovers()).toEqual([]);
	});
});

describe("SubtitleExtractorService storage modes and adoption", () => {
	test("resolves the storage mode once for an eight-track batch and lands every rendition under it", async () => {
		const mediaPath = "/media/movie-batch-mode.mkv";
		const globalDirectory = resolveSubtitleDirectory("global", mediaPath);
		const bodies = [
			"WEBVTT\n\nmode-0",
			"WEBVTT\n\nmode-1",
			"WEBVTT\n\nmode-2",
			"WEBVTT\n\nmode-3",
			"WEBVTT\n\nmode-4",
			"WEBVTT\n\nmode-5",
			"WEBVTT\n\nmode-6",
			"WEBVTT\n\nmode-7",
		];
		let resolveCalls = 0;
		const { extractor, ffmpegCalls } = createExtractor({
			resolveStorageMode: () => {
				resolveCalls += 1;

				return Promise.resolve("global");
			},
			runFfmpeg: async (args) => {
				await writeWebVttOutputs(args, bodies);

				return { exitCode: 0, stderr: "" };
			},
		});
		const tracks = bodies.map((_, index) => ({ subtitleId: `mode-${index}`, streamIndex: index + 2 }));

		try {
			const results = await extractor.extractBatchToVtt(mediaPath, tracks);

			expect(resolveCalls).toBe(1);
			expect(ffmpegCalls).toHaveLength(1);
			expect(results.every((result) => result.status === "extracted")).toBe(true);
			for (const [index, bodyText] of bodies.entries()) {
				expect(await readFile(subtitleVttPathFor("global", mediaPath, `mode-${index}`), "utf8")).toBe(bodyText);
			}
			expect((await readdir(globalDirectory)).toSorted()).toEqual([
				"manifest.json",
				"mode-0.vtt",
				"mode-1.vtt",
				"mode-2.vtt",
				"mode-3.vtt",
				"mode-4.vtt",
				"mode-5.vtt",
				"mode-6.vtt",
				"mode-7.vtt",
			]);
			const manifest = JSON.parse(await readFile(join(globalDirectory, SUBTITLE_MANIFEST_FILE), "utf8")) as {
				renditions: Array<{ fileName: string; streamIndex: number; subtitleId: string }>;
			};
			expect(manifest.renditions).toEqual(
				tracks.map((track) => ({ fileName: `${track.subtitleId}.vtt`, streamIndex: track.streamIndex, subtitleId: track.subtitleId })),
			);
		} finally {
			await removeTree(globalDirectory);
		}
	});
});

describe("SubtitleExtractorService sidecar and manifest fallbacks", () => {
	test("lands renditions and their manifest in the sidecar directory under the sidecar storage mode", async () => {
		const mediaPath = join(subtitlesDir, "movie-sidecar.mkv");
		await writeFile(mediaPath, "sidecar-source", "utf8");
		const { extractor, ffmpegCalls } = createExtractor({
			resolveStorageMode: () => Promise.resolve("sidecar"),
			runFfmpeg: async (args) => {
				await writeWebVttOutputs(args, ["WEBVTT\n\nside-a", "WEBVTT\n\nside-b"]);

				return { exitCode: 0, stderr: "" };
			},
		});

		const results = await extractor.extractBatchToVtt(mediaPath, [
			{ subtitleId: "side-a", streamIndex: 2 },
			{ subtitleId: "side-b", streamIndex: 5 },
		]);

		expect(ffmpegCalls).toHaveLength(1);
		expect(results.map((result) => result.status)).toEqual(["extracted", "extracted"]);
		const sidecarDirectory = subtitleSidecarDirectory(mediaPath);
		expect((await readdir(sidecarDirectory)).toSorted()).toEqual(["manifest.json", "side-a.vtt", "side-b.vtt"]);
		expect(await readFile(join(sidecarDirectory, "side-a.vtt"), "utf8")).toBe("WEBVTT\n\nside-a");
		expect(await readFile(join(sidecarDirectory, "side-b.vtt"), "utf8")).toBe("WEBVTT\n\nside-b");
		const manifest = JSON.parse(await readFile(join(sidecarDirectory, SUBTITLE_MANIFEST_FILE), "utf8")) as {
			renditions: Array<{ fileName: string; streamIndex: number; subtitleId: string }>;
			size: number | null;
			version: number;
		};
		expect(manifest.version).toBe(1);
		expect(manifest.size).toBe(14);
		expect(manifest.renditions).toEqual([
			{ fileName: "side-a.vtt", streamIndex: 2, subtitleId: "side-a" },
			{ fileName: "side-b.vtt", streamIndex: 5, subtitleId: "side-b" },
		]);
	});

	test("extracts fresh renditions when the cache manifest is corrupt", async () => {
		const outcome = await extractFreshRendition({
			bodyText: "WEBVTT\n\nfresh-corrupt",
			mediaFileName: "movie-corrupt.mkv",
			seedManifestDirectory: async (globalDirectory) => {
				await mkdir(globalDirectory, { recursive: true });
				await writeFile(join(globalDirectory, SUBTITLE_MANIFEST_FILE), "{not-json", "utf8");
			},
			subtitleId: "fresh-corrupt",
		});

		expect(outcome.ffmpegCallCount).toBe(1);
		expect(outcome.statuses).toEqual(["extracted"]);
		expect(outcome.storedBody).toBe("WEBVTT\n\nfresh-corrupt");
		expect(outcome.manifestRenditions).toEqual([{ fileName: "fresh-corrupt.vtt", streamIndex: 2, subtitleId: "fresh-corrupt" }]);
		expect(outcome.dirListing).toEqual(["fresh-corrupt.vtt", "manifest.json"]);
	});

	test("extracts fresh renditions and writes a manifest when no cache manifest exists", async () => {
		const outcome = await extractFreshRendition({
			bodyText: "WEBVTT\n\nfresh-no-manifest",
			mediaFileName: "movie-no-manifest.mkv",
			subtitleId: "fresh-no-manifest",
		});

		expect(outcome.ffmpegCallCount).toBe(1);
		expect(outcome.statuses).toEqual(["extracted"]);
		expect(outcome.storedBody).toBe("WEBVTT\n\nfresh-no-manifest");
		expect(outcome.manifestRenditions).toEqual([{ fileName: "fresh-no-manifest.vtt", streamIndex: 2, subtitleId: "fresh-no-manifest" }]);
		expect(outcome.dirListing).toEqual(["fresh-no-manifest.vtt", "manifest.json"]);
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
				await writeWebVttOutputs(args, [`WEBVTT\n\n${"x".repeat(900)}`, `WEBVTT\n\n${"y".repeat(900)}`, "WEBVTT\n\nthird"]);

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
