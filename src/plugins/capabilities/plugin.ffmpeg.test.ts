import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { systemResourcesService } from "@/config/system-resources.service";
import { type FfmpegRunOptions, ffMpegService } from "@/integrations/ffmpeg/ffmpeg.service";
import { deleteFile as actualDeleteFile, fileExists as actualFileExists } from "@/utils/filesystem/file.utils";

import { insertMovieMediaFile } from "../../../tests/helpers/media.fixture";
import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../tests/helpers/module-mock.helper";
import { insertLibraries, insertLibraryPaths } from "../../../tests/helpers/rows.fixture";
import { useTempDir } from "../../../tests/helpers/temp-dir.helper";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { pluginFfmpegService } from "./plugin.ffmpeg";

// The mock replaces the module, so the real implementation is captured before
// it lands: a mock that called back into the module it replaces would recurse.
const realDeleteFile = actualDeleteFile;
const realFileExists = actualFileExists;

let fileExistsImpl: (path: string) => Promise<boolean> = realFileExists;
mockModuleWithRealExports("@/utils/filesystem/file.utils", {
	deleteFile: realDeleteFile,
	fileExists: (path: string) => fileExistsImpl(path),
});

const db = useTestDatabase();
const tempDir = useTempDir();
const activeStubs: Array<{ restore(): void }> = [];
const OUTPUT_FILE_RE = /\.(webp|jpe?g)$/;
const FAKE_FRAME_BYTES = [0x01, 0x02, 0x03];
let mediaFileId = "";

/** The service only stats/reads ffmpeg's output files, never decodes them —
 * the stub fakes a successful encode by writing bytes to every output path. */
function contentBytes(content: Blob | Uint8Array): number {
	return content instanceof Uint8Array ? content.byteLength : content.size;
}

/** Records the options handed to each ffmpeg spawn, for option-normalization pins. */
function stubRunOptions(): FfmpegRunOptions[] {
	const seen: FfmpegRunOptions[] = [];
	activeStubs.push(
		stubMethod(ffMpegService, "runToCompletion", (_args: string[], options: FfmpegRunOptions) => {
			seen.push(options);

			return Promise.resolve({ exitCode: 0, stdout: new Uint8Array(), stderr: "" });
		}),
	);

	return seen;
}

function stubRunToCompletion(exitCode: number) {
	activeStubs.push(
		stubMethod(ffMpegService, "runToCompletion", (args: string[]) => {
			for (const arg of args) {
				if (OUTPUT_FILE_RE.test(arg)) writeFileSync(arg, Buffer.from(FAKE_FRAME_BYTES));
			}

			return Promise.resolve({ exitCode, stdout: new Uint8Array(), stderr: exitCode === 0 ? "" : "mock failure" });
		}),
	);
}

/** A real file inside a library registered in the test database: the only kind of input runAnalyse accepts. */
async function libraryInput(): Promise<string> {
	const library = join(tempDir(), "library");
	mkdirSync(library);
	const input = join(library, "movie.mkv");
	writeFileSync(input, "");
	const [row] = await insertLibraries(db.client(), { name: "Analysis library", type: "movies" });
	if (!row) throw new Error("Expected the library insert to return a row");
	await insertLibraryPaths(db.client(), { libraryId: row.id, stableKey: "analysis-library", path: library });

	return input;
}

beforeEach(async () => {
	activeStubs.length = 0;
	mediaFileId = await insertMovieMediaFile(db.client(), "/media/movie.mkv", "meta-1");
	fileExistsImpl = () => Promise.resolve(true);
});

afterEach(() => {
	fileExistsImpl = realFileExists;
	for (const stub of activeStubs.toReversed()) stub.restore();
});

// The next test file must get the real module back.
afterAll(() => {
	restoreModuleMocks();
});

/** A promise the test settles by hand, to hold ffmpeg at a known point. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
	let settle!: () => void;
	const promise = new Promise<void>((resolve) => {
		settle = resolve;
	});

	return { promise, resolve: settle };
}

/** Holds every ffmpeg spawn at `gate` while counting how many run at once. */
function stubGatedRunToCompletion(gate: { promise: Promise<void> }): { readonly entered: number; readonly peak: number } {
	const state = { entered: 0, peak: 0 };
	activeStubs.push(
		stubMethod(ffMpegService, "runToCompletion", async (args: string[]) => {
			state.entered++;
			state.peak = Math.max(state.peak, state.entered);
			await gate.promise;
			for (const arg of args) {
				if (OUTPUT_FILE_RE.test(arg)) writeFileSync(arg, Buffer.from(FAKE_FRAME_BYTES));
			}
			state.entered--;

			return { exitCode: 0, stdout: new Uint8Array(), stderr: "" };
		}),
	);

	return state;
}

/** Lets queued calls finish their pre-semaphore work (validation, media lookup) until `reached` holds, instead of guessing a fixed number of event-loop turns. */
async function letQueuedWorkReachSemaphore(reached: () => boolean): Promise<void> {
	for (let turn = 0; turn < 5_000 && !reached(); turn++)
		await new Promise<void>((resolve) => {
			setImmediate(resolve);
		});
}

describe("pluginFfmpegService.runAnalyse", () => {
	test("hands ffmpeg the 1000 ms timeout floor when a plugin asks for less", async () => {
		const stub = stubMethod(ffMpegService, "runToCompletion", () => Promise.resolve({ exitCode: 0, stdout: new Uint8Array(), stderr: "" }));
		activeStubs.push(stub);

		await pluginFfmpegService.runAnalyse(["-i", await libraryInput(), "-f", "null", "-"], { timeoutMs: 500 });

		expect(stub.calls[0]?.[1]).toMatchObject({ timeoutMs: 1_000 });
	});

	test("uses the default timeout when a plugin asks for a non-finite timeout", async () => {
		const seen = stubRunOptions();
		const input = await libraryInput();

		await pluginFfmpegService.runAnalyse(["-i", input, "-f", "null", "-"], { timeoutMs: Number.NaN });
		await pluginFfmpegService.runAnalyse(["-i", input, "-f", "null", "-"], { timeoutMs: Number.POSITIVE_INFINITY });

		// 600_000 ms is the server ffmpeg timeout the default falls back to.
		expect(seen.map((options) => options.timeoutMs)).toEqual([600_000, 600_000]);
	});

	test("drops a non-finite stdout cap so the service default applies", async () => {
		const seen = stubRunOptions();
		const input = await libraryInput();

		await pluginFfmpegService.runAnalyse(["-i", input, "-f", "null", "-"], { maxStdoutBytes: Number.NaN });
		await pluginFfmpegService.runAnalyse(["-i", input, "-f", "null", "-"], { maxStdoutBytes: Number.POSITIVE_INFINITY });

		expect(seen.map((options) => options.maxOutputBytes)).toEqual([undefined, undefined]);
	});

	test("keeps a finite timeout and stdout cap, flooring the cap", async () => {
		const seen = stubRunOptions();

		await pluginFfmpegService.runAnalyse(["-i", await libraryInput(), "-f", "null", "-"], { timeoutMs: 5_000, maxStdoutBytes: 1234.9 });

		expect(seen[0]?.timeoutMs).toBe(5_000);
		expect(seen[0]?.maxOutputBytes).toBe(1234);
	});

	test("never pipes ffmpeg stdout when extracting a frame, because the result is read from the output file", async () => {
		const stub = stubMethod(ffMpegService, "runToCompletion", (args: string[]) => {
			for (const arg of args) {
				if (OUTPUT_FILE_RE.test(arg)) writeFileSync(arg, Buffer.from(FAKE_FRAME_BYTES));
			}

			return Promise.resolve({ exitCode: 0, stdout: new Uint8Array(), stderr: "" });
		});
		activeStubs.push(stub);

		const frame = await pluginFfmpegService.extractFrame({ mediaFileId, timeMs: 1_000, width: 320 });

		expect(frame.contentType).toBe("image/webp");
		expect(stub.calls.map((call) => call[1])).toEqual([expect.objectContaining({ stdout: "ignore" })]);
	});

	test("runs only one analysis at a time when the heavy-subprocess budget is one", async () => {
		activeStubs.push(stubMethod(systemResourcesService, "getHeavySubprocessConcurrency", () => 1));
		let entered = 0;
		let peak = 0;
		const gate = deferred();
		const firstEntered = deferred();
		activeStubs.push(
			stubMethod(ffMpegService, "runToCompletion", async () => {
				entered++;
				peak = Math.max(peak, entered);
				firstEntered.resolve();
				await gate.promise;
				entered--;

				return { exitCode: 0, stdout: new Uint8Array(), stderr: "" };
			}),
		);

		const input = await libraryInput();
		const runs = [1, 2, 3].map(() => pluginFfmpegService.runAnalyse(["-i", input, "-f", "null", "-"]));

		try {
			await firstEntered.promise;
			expect(peak).toBe(1);
		} finally {
			gate.resolve();
			await Promise.allSettled(runs);
		}
		const results = await Promise.all(runs);
		expect(results.map((result) => result.exitCode)).toEqual([0, 0, 0]);
		expect(peak).toBe(1);
	});
});

describe("pluginFfmpegService.extractFrame", () => {
	test("rejects an unknown media file", async () => {
		await expect(pluginFfmpegService.extractFrame({ mediaFileId: "missing", timeMs: 1_000, width: 320 })).rejects.toMatchObject({
			code: "plugin.ffmpeg.media_not_found",
		});
	});

	test("returns the encoded webp bytes for a successful extraction", async () => {
		stubRunToCompletion(0);

		const frame = await pluginFfmpegService.extractFrame({ mediaFileId, timeMs: 1_000, width: 320 });

		expect(frame.contentType).toBe("image/webp");
		expect(contentBytes(frame.content)).toBe(FAKE_FRAME_BYTES.length);
	});

	test("runs only one frame extraction at a time when the heavy-subprocess budget is one", async () => {
		activeStubs.push(stubMethod(systemResourcesService, "getHeavySubprocessConcurrency", () => 1));
		const gate = deferred();
		const state = stubGatedRunToCompletion(gate);

		const runs = [1, 2, 3].map(() => pluginFfmpegService.extractFrame({ mediaFileId, timeMs: 1_000, width: 320 }));

		try {
			await letQueuedWorkReachSemaphore(() => state.entered >= 1);
			expect(state.entered).toBe(1);
			expect(state.peak).toBe(1);
		} finally {
			gate.resolve();
			await Promise.allSettled(runs);
		}
		const frames = await Promise.all(runs);
		expect(frames.map((frame) => frame.contentType)).toEqual(["image/webp", "image/webp", "image/webp"]);
		expect(frames.map((frame) => contentBytes(frame.content))).toEqual([
			FAKE_FRAME_BYTES.length,
			FAKE_FRAME_BYTES.length,
			FAKE_FRAME_BYTES.length,
		]);
		expect(state.peak).toBe(1);
	});

	test("extracts a frame only after a running analysis releases the heavy-subprocess budget", async () => {
		activeStubs.push(stubMethod(systemResourcesService, "getHeavySubprocessConcurrency", () => 1));
		const gate = deferred();
		const state = stubGatedRunToCompletion(gate);

		const analyse = pluginFfmpegService.runAnalyse(["-i", await libraryInput(), "-f", "null", "-"]);
		const frameRun = pluginFfmpegService.extractFrame({ mediaFileId, timeMs: 1_000, width: 320 });

		try {
			await letQueuedWorkReachSemaphore(() => state.entered >= 1);
			expect(state.entered).toBe(1);
			expect(state.peak).toBe(1);
		} finally {
			gate.resolve();
			await Promise.allSettled([analyse, frameRun]);
		}
		const [analysis, frame] = await Promise.all([analyse, frameRun]);
		expect(analysis.exitCode).toBe(0);
		expect(frame.contentType).toBe("image/webp");
		expect(contentBytes(frame.content)).toBe(FAKE_FRAME_BYTES.length);
		expect(state.entered).toBe(0);
	});

	test("cleans the temp output and reports process failures", async () => {
		stubRunToCompletion(1);
		const tempDir = serverConfig.paths.transcodeTmp;

		await expect(pluginFfmpegService.extractFrame({ mediaFileId, timeMs: 1_000, width: 320 })).rejects.toMatchObject({
			code: "plugin.ffmpeg.process_failed",
		});

		const leftovers = existsSync(tempDir) ? readdirSync(tempDir).filter((name) => name.startsWith("frame_")) : [];
		expect(leftovers).toEqual([]);
	});
});

describe("pluginFfmpegService.extractSprite", () => {
	test("assembles a sprite sheet from per-frame extractions", async () => {
		stubRunToCompletion(0);

		const sprite = await pluginFfmpegService.extractSprite({
			mediaFileId,
			timeMs: [1_000, 2_000],
			width: 256,
			height: 144,
			columns: 2,
		});

		expect(sprite).toMatchObject({
			contentType: "image/webp",
			frameWidth: 256,
			frameHeight: 144,
			columns: 2,
			rows: 1,
		});
		expect(contentBytes(sprite.content)).toBe(FAKE_FRAME_BYTES.length);
	});

	test("extracts sprite frames in batches of five per ffmpeg spawn", async () => {
		const spawns: string[][] = [];
		activeStubs.push(
			stubMethod(ffMpegService, "runToCompletion", (args: string[]) => {
				spawns.push(args);
				for (const arg of args) {
					if (OUTPUT_FILE_RE.test(arg)) writeFileSync(arg, Buffer.from(FAKE_FRAME_BYTES));
				}

				return Promise.resolve({ exitCode: 0, stdout: new Uint8Array(), stderr: "" });
			}),
		);

		const sprite = await pluginFfmpegService.extractSprite({
			mediaFileId,
			timeMs: [1_000, 2_000, 3_000, 4_000, 5_000, 6_000, 7_000, 8_000, 9_000, 10_000, 11_000, 12_000],
			width: 256,
			height: 144,
			columns: 4,
		});

		const batches = spawns.filter((args) => args.includes("-map"));
		expect(batches.map((args) => args.filter((arg) => OUTPUT_FILE_RE.test(arg)).length).toSorted((a, b) => b - a)).toEqual([5, 5, 2]);
		expect(sprite.columns).toBe(4);
		expect(sprite.rows).toBe(3);
		expect(sprite.contentType).toBe("image/webp");
		expect(contentBytes(sprite.content)).toBe(FAKE_FRAME_BYTES.length);
	});

	test("runs only one sprite batch at a time across concurrent builds when the heavy-subprocess budget is one", async () => {
		activeStubs.push(stubMethod(systemResourcesService, "getHeavySubprocessConcurrency", () => 1));
		const gate = deferred();
		const state = stubGatedRunToCompletion(gate);
		const request = {
			mediaFileId,
			timeMs: [1_000, 2_000, 3_000, 4_000, 5_000, 6_000, 7_000, 8_000, 9_000, 10_000, 11_000, 12_000],
			width: 256,
			height: 144,
			columns: 4,
		};

		const runs = [pluginFfmpegService.extractSprite(request), pluginFfmpegService.extractSprite(request)];

		try {
			await letQueuedWorkReachSemaphore(() => state.entered >= 1);
			expect(state.entered).toBe(1);
			expect(state.peak).toBe(1);
		} finally {
			gate.resolve();
			// Drain the builds even when an assertion failed: work left running
			// into the next test would hit its restored stubs.
			await Promise.allSettled(runs);
		}
		const sprites = await Promise.all(runs);
		expect(sprites.map((sprite) => sprite.columns)).toEqual([4, 4]);
		expect(sprites.map((sprite) => sprite.rows)).toEqual([3, 3]);
		expect(sprites.map((sprite) => contentBytes(sprite.content))).toEqual([FAKE_FRAME_BYTES.length, FAKE_FRAME_BYTES.length]);
		expect(state.peak).toBe(1);
	});

	test("rejects an unknown media file before touching ffmpeg", async () => {
		activeStubs.push(stubMethod(ffMpegService, "runToCompletion", () => Promise.reject(new Error("ffmpeg must not run"))));

		await expect(
			pluginFfmpegService.extractSprite({ mediaFileId: "missing", timeMs: [1_000], width: 256, height: 144, columns: 1 }),
		).rejects.toMatchObject({ code: "plugin.ffmpeg.media_not_found" });
	});
});
