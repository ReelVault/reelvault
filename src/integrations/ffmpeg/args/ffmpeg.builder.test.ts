import { afterAll, afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test";
import { mkdtemp, readdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Subprocess, sleep } from "bun";
import { removeTree } from "@/utils/filesystem/directory.utils";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../tests/helpers/module-mock.helper";

type ExitCallback = (
	process: Subprocess,
	exitCode: number | null,
	signalCode: NodeJS.Signals | number | null,
	error?: Bun.ErrorLike,
) => void;

let capturedCommand: string[] = [];
let capturedExit: ExitCallback | undefined;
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
	runTracked: (options: { cmd: string[]; onExit?: ExitCallback }) => {
		capturedCommand = options.cmd;
		capturedExit = options.onExit;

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

describe("FFmpegBuilder stats arguments", () => {
	test("keeps -stats for a transcode", () => {
		new FFmpegBuilder().input("/media/movie.mkv").run("/tmp/playlist.m3u8");

		expect(capturedCommand).toContain("-stats");
		expect(capturedCommand).toContain("-nostdin");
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
