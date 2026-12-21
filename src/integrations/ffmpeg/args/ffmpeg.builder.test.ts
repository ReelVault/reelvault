import { afterAll, afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { sleep, type Subprocess } from "bun";

import { removeTree } from "@/utils/filesystem/directory.utils";

import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../tests/helpers/module-mock.helper";
import type { FFmpegProgress } from "./ffmpeg.builder";

type ExitCallback = (
	process: Subprocess,
	exitCode: number | null,
	signalCode: NodeJS.Signals | number | null,
	error?: Bun.ErrorLike,
) => void;

let capturedCommand: string[] = [];
let capturedExit: ExitCallback | undefined;
let capturedStderrTail: (() => string) | undefined;
let stderrController: ReadableStreamDefaultController<Uint8Array> | undefined;
let fakeProcess: Subprocess;

/** Each run needs a fresh stderr stream: a stream already being monitored is locked. */
function createFakeProcess(): Subprocess {
	stderrController = undefined;

	return {
		pid: 4242,
		exitCode: null,
		signalCode: null,
		stderr: new ReadableStream<Uint8Array>({
			start(controller) {
				stderrController = controller;
			},
		}),
	} as unknown as Subprocess;
}

mockModuleWithRealExports("@/integrations/ffmpeg/process/ffmpeg.spawn.utils", {
	runTracked: (options: { cmd: string[]; onExit?: ExitCallback; stderrTail?: () => string }) => {
		capturedCommand = options.cmd;
		capturedExit = options.onExit;
		capturedStderrTail = options.stderrTail;

		return {
			process: fakeProcess,
			unreaped: new Promise<never>(() => {
				// intentionally empty — the fake process never needs reaping
			}),
			timedOut: () => false,
			cleanup: () => {
				// intentionally empty
			},
		};
	},
});

const { FFmpegBuilder } = await import("./ffmpeg.builder");

const directories: string[] = [];

beforeEach(() => {
	fakeProcess = createFakeProcess();
	capturedCommand = [];
	capturedExit = undefined;
	capturedStderrTail = undefined;
});

afterEach(async () => {
	await Promise.all(directories.splice(0).map((directory) => removeTree(directory)));
	setSystemTime();
});

afterAll(() => {
	restoreModuleMocks();
});

async function logsDirectory(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "reelvault-builder-log-"));
	directories.push(directory);

	return directory;
}

async function logFile(root: string): Promise<string> {
	const [date] = await readdir(join(root, "ffmpeg"));
	if (!date) throw new Error("No dated ffmpeg log directory");

	const [file] = await readdir(join(root, "ffmpeg", date));
	if (!file) throw new Error("No ffmpeg operation log file");

	return join(root, "ffmpeg", date, file);
}

async function loggedContent(root: string, marker: string): Promise<string> {
	for (let attempt = 0; attempt < 100; attempt += 1) {
		try {
			const content = await readFile(await logFile(root), "utf8");
			if (content.includes(marker)) return content;
		} catch {
			// The dated directory is created synchronously, but the log file is
			// opened asynchronously: a first read can land before it exists.
		}

		await sleep(10);
	}

	throw new Error("ffmpeg operation log did not receive the stats line");
}

/** The monitor consumes the fake stderr stream asynchronously; poll until its effects are visible. */
async function waitForCondition(condition: () => boolean): Promise<void> {
	for (let attempt = 0; attempt < 100; attempt += 1) {
		if (condition()) return;

		await sleep(10);
	}
}

function enqueueStderr(text: string): void {
	if (!stderrController) throw new Error("builder did not attach to stderr");

	stderrController.enqueue(new TextEncoder().encode(text));
}

describe("FFmpegBuilder stats arguments", () => {
	test("keeps -stats for a transcode", () => {
		new FFmpegBuilder().input("/media/movie.mkv").run("/tmp/playlist.m3u8");

		expect(capturedCommand).toContain("-stats");
		expect(capturedCommand).toContain("-nostdin");
	});

	test("admits only file and crypto protocols for its input", () => {
		new FFmpegBuilder().input("/media/movie.mkv").run("/tmp/playlist.m3u8");

		const whitelistIndex = capturedCommand.indexOf("-protocol_whitelist");
		expect(capturedCommand.slice(whitelistIndex, whitelistIndex + 4)).toEqual([
			"-protocol_whitelist",
			"file,crypto",
			"-i",
			"/media/movie.mkv",
		]);
	});

	test("omits -stats when the builder is told the streams are copied", () => {
		new FFmpegBuilder().withoutStats().input("/media/movie.mkv").run("/tmp/playlist.m3u8");

		expect(capturedCommand).not.toContain("-stats");
		expect(capturedCommand).toContain("-nostdin");
	});

	test("writes a parsed stats line only once to the operation log", async () => {
		setSystemTime(new Date(2026, 2, 14, 12));
		const root = await logsDirectory();
		new FFmpegBuilder()
			.withOperationLog({ operationId: "op-1", mode: "transcode", inputPath: "/media/movie.mkv", logsDirectory: root })
			.input("/media/movie.mkv")
			.run("/tmp/playlist.m3u8");
		if (!stderrController) throw new Error("builder did not attach to stderr");

		const statsLine = "frame= 12 fps=30 time=00:00:01.00 speed=1.2x";
		stderrController.enqueue(new TextEncoder().encode(`${statsLine}\r`));
		capturedExit?.(fakeProcess, 0, null);
		stderrController.close();

		const content = await loggedContent(root, statsLine);
		expect(content.split(statsLine)).toHaveLength(2);
		expect(content).not.toContain("[progress]");
	});
});

describe("FFmpegBuilder stderr line inspection", () => {
	test("delivers parsed progress only from stats lines carrying frame=", async () => {
		const progresses: FFmpegProgress[] = [];
		new FFmpegBuilder()
			.onProgress((progress) => progresses.push(progress))
			.input("/media/movie.mkv")
			.run("/tmp/playlist.m3u8");

		enqueueStderr("Input #0, matroska, from '/media/movie.mkv':\n");
		enqueueStderr("fps=30 time=00:00:01.00 speed=1.2x\n");
		enqueueStderr("frame= 12 fps=30 time=00:00:01.00 speed=1.2x\n");
		enqueueStderr("frame=abc fps=30 time=00:00:01.00 speed=1.2x\n");
		enqueueStderr("[error] encoder died\n");
		stderrController?.close();

		await waitForCondition(() => progresses.length === 1);
		expect(progresses).toEqual([{ frame: 12, fps: 30, time: "00:00:01.00", speed: "1.2x" }]);
	});

	test("delivers trimmed error lines regardless of case when only an error listener is registered", async () => {
		const errors: string[] = [];
		new FFmpegBuilder()
			.onError((error) => errors.push(error))
			.input("/media/movie.mkv")
			.run("/tmp/playlist.m3u8");

		enqueueStderr("  ERROR: encoder died  \n");
		enqueueStderr("Fatal boom\n");
		enqueueStderr("frame= 12 fps=30 time=00:00:01.00 speed=1.2x\n");
		enqueueStderr("terror in the substring\n");
		enqueueStderr("everything is fine\n");
		stderrController?.close();

		await waitForCondition(() => errors.length === 3);
		expect(errors).toEqual(["ERROR: encoder died", "Fatal boom", "terror in the substring"]);
	});

	test("delivers both the error and the progress from one mixed line when both listeners are registered", async () => {
		const progresses: FFmpegProgress[] = [];
		const errors: string[] = [];
		new FFmpegBuilder()
			.onProgress((progress) => progresses.push(progress))
			.onError((error) => errors.push(error))
			.input("/media/movie.mkv")
			.run("/tmp/playlist.m3u8");

		enqueueStderr("error frame= 99 fps=25.5 time=00:00:03.50 speed=0.99x\n");
		stderrController?.close();

		await waitForCondition(() => progresses.length === 1 && errors.length === 1);
		expect(errors).toEqual(["error frame= 99 fps=25.5 time=00:00:03.50 speed=0.99x"]);
		expect(progresses).toEqual([{ frame: 99, fps: 25.5, time: "00:00:03.50", speed: "0.99x" }]);
	});
});

describe("FFmpegBuilder stderr tail", () => {
	test("keeps only the trimmed non-empty lines in order without any listener", async () => {
		new FFmpegBuilder().input("/media/movie.mkv").run("/tmp/playlist.m3u8");

		enqueueStderr("  first line  \n\n   \nsecond line\r\nthird line");
		stderrController?.close();

		await waitForCondition(() => capturedStderrTail?.().includes("third line") ?? false);
		expect(capturedStderrTail?.()).toBe("first line\nsecond line\nthird line");
	});

	test("retains only the last forty lines after a thousand-line flood", async () => {
		new FFmpegBuilder().input("/media/movie.mkv").run("/tmp/playlist.m3u8");

		const flood: string[] = [];
		for (let index = 0; index < 1000; index += 1) flood.push(`flood-${index}`);
		enqueueStderr(`${flood.join("\n")}\n`);
		stderrController?.close();

		await waitForCondition(() => capturedStderrTail?.().includes("flood-999") ?? false);
		expect(capturedStderrTail?.()).toBe(
			[
				"flood-960",
				"flood-961",
				"flood-962",
				"flood-963",
				"flood-964",
				"flood-965",
				"flood-966",
				"flood-967",
				"flood-968",
				"flood-969",
				"flood-970",
				"flood-971",
				"flood-972",
				"flood-973",
				"flood-974",
				"flood-975",
				"flood-976",
				"flood-977",
				"flood-978",
				"flood-979",
				"flood-980",
				"flood-981",
				"flood-982",
				"flood-983",
				"flood-984",
				"flood-985",
				"flood-986",
				"flood-987",
				"flood-988",
				"flood-989",
				"flood-990",
				"flood-991",
				"flood-992",
				"flood-993",
				"flood-994",
				"flood-995",
				"flood-996",
				"flood-997",
				"flood-998",
				"flood-999",
			].join("\n"),
		);
	});
});
