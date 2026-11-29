import { afterEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import fs, { existsSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FfmpegOperationLog } from "@/integrations/ffmpeg/ffmpeg.operation-log";
import { removeTree } from "@/utils/directory.utils";
import { readFile } from "@/utils/file.utils";

const temporaryDirectories: string[] = [];

afterEach(async () => {
	await Promise.all(temporaryDirectories.splice(0).map((directory) => removeTree(directory)));
	setSystemTime();
});

async function newLogsDirectory(): Promise<string> {
	const directory = await mkdtemp(join(tmpdir(), "reelvault-ffmpeg-log-"));
	temporaryDirectories.push(directory);

	return directory;
}

function options(logsDirectory: string, operationId: string) {
	return {
		operationId,
		mode: "transcode" as const,
		inputPath: "/media/movie.mkv",
		outputPath: "/tmp/playlist.m3u8",
		command: ["ffmpeg", "-i", "/media/movie.mkv", "/tmp/playlist.m3u8"],
		logsDirectory,
	};
}

describe("FfmpegOperationLog", () => {
	it("stores the command, stderr and exit details with one line per stats line", async () => {
		setSystemTime(new Date(2026, 2, 14, 12));
		const directory = await newLogsDirectory();
		const log = new FfmpegOperationLog(options(directory, "session/1"));
		const statsLine = "frame= 12 fps=30 time=00:00:01.00 speed=1.2x";

		log.writeStderr(statsLine);
		await log.finish(0, null);

		const content = await readFile(log.filePath, "utf8");
		expect(content).toContain("operationId: session/1");
		expect(content).toContain("mode: transcode");
		expect(content).toContain("command: 'ffmpeg' '-i' '/media/movie.mkv' '/tmp/playlist.m3u8'");
		expect(content.split(statsLine)).toHaveLength(2);
		expect(content).not.toContain("[progress]");
		expect(content).toContain("exitCode: 0");
		expect(log.filePath).toContain(join("ffmpeg", "2026-03-14"));
	});

	it("creates the dated directory before the first log of the day writes", async () => {
		setSystemTime(new Date(2026, 2, 14, 12));
		const directory = await newLogsDirectory();
		const log = new FfmpegOperationLog(options(directory, "first-of-day"));

		expect(existsSync(join(directory, "ffmpeg", "2026-03-14"))).toBe(true);
		await log.finish(0, null);
		expect(await readFile(log.filePath, "utf8")).toContain("=== FFmpeg operation started ===");
	});

	it("creates the dated directory once for every log of that day", async () => {
		setSystemTime(new Date(2026, 2, 14, 12));
		const directory = await newLogsDirectory();
		const calls: string[] = [];
		const mkdir = spyOn(fs, "mkdirSync").mockImplementation(((path: string) => {
			calls.push(path);

			return undefined;
		}) as typeof fs.mkdirSync);

		try {
			const first = new FfmpegOperationLog(options(directory, "first"));
			const second = new FfmpegOperationLog(options(directory, "second"));
			await first.finish(0, null);
			await second.finish(0, null);
		} finally {
			mkdir.mockRestore();
		}

		expect(calls).toEqual([join(directory, "ffmpeg", "2026-03-14")]);
	});
});
