import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFile, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { unzipSync } from "fflate";
import { serverConfig } from "@/config/server/server.config";
import { adminLogsService } from "@/services/admin/admin-logs.service";
import { createDirectory, removeTree } from "@/utils/filesystem/directory.utils";

function jsonLine(message: string): string {
	return `${JSON.stringify({ level: 30, time: Date.now(), msg: message, module: "Test" })}\n`;
}

describe("AdminService getLogs tail cache", () => {
	let testLogsDir: string;
	let originalLogsPath: string;
	let logPath: string;

	beforeEach(async () => {
		originalLogsPath = serverConfig.paths.logs;
		testLogsDir = await mkdtemp(join(tmpdir(), "reelvault-admin-logs-tail-"));
		serverConfig.paths.logs = testLogsDir;
		logPath = join(testLogsDir, "reelvault.log");
		await writeFile(logPath, Array.from({ length: 20 }, (_, index) => jsonLine(`line-${index}`)).join(""));
	});

	afterEach(async () => {
		serverConfig.paths.logs = originalLogsPath;
		await removeTree(testLogsDir);
	});

	test("shows lines appended after the first read", async () => {
		const first = await adminLogsService.getLogs({ fileId: "reelvault.log", limit: 5 });
		expect(first.data[0]).toMatchObject({ msg: "line-19" });

		await appendFile(logPath, jsonLine("line-newest"));

		const second = await adminLogsService.getLogs({ fileId: "reelvault.log", limit: 5 });
		expect(second.data[0]).toMatchObject({ msg: "line-newest" });
	});

	test("shows only the new file after a log rotation truncates it", async () => {
		await adminLogsService.getLogs({ fileId: "reelvault.log", limit: 5 });

		await writeFile(logPath, jsonLine("fresh-after-rotation"));

		const afterRotation = await adminLogsService.getLogs({ fileId: "reelvault.log", limit: 5 });
		expect(afterRotation.data).toHaveLength(1);
		expect(afterRotation.data[0]).toMatchObject({ msg: "fresh-after-rotation" });
	});

	test("filters by level and search", async () => {
		await appendFile(logPath, `${JSON.stringify({ level: 50, time: Date.now(), msg: "boom", module: "Test" })}\n`);

		const errors = await adminLogsService.getLogs({ fileId: "reelvault.log", level: "error", limit: 5 });
		expect(errors.data).toHaveLength(1);
		expect(errors.data[0]).toMatchObject({ msg: "boom", levelName: "error" });

		const search = await adminLogsService.getLogs({ fileId: "reelvault.log", q: "boom", limit: 5 });
		expect(search.data).toHaveLength(1);
	});

	test("reports the served window for a file larger than the tail window", async () => {
		await writeFile(logPath, jsonLine("bulk").repeat(40_000));

		const page = await adminLogsService.getLogs({ fileId: "reelvault.log", limit: 5 });

		expect(page.truncated).toBe(true);
		// The served window is the 2 MiB tail.
		expect(page.windowBytes).toBe(2_097_152);
	});
});

describe("AdminService log bundle", () => {
	let testLogsDir: string;
	let originalLogsPath: string;

	beforeEach(async () => {
		originalLogsPath = serverConfig.paths.logs;
		testLogsDir = await mkdtemp(join(tmpdir(), "reelvault-admin-logs-bundle-"));
		serverConfig.paths.logs = testLogsDir;
		await writeFile(join(testLogsDir, "reelvault.log"), jsonLine("main"));
		await createDirectory(join(testLogsDir, "ffmpeg"));
		await writeFile(join(testLogsDir, "ffmpeg", "transcode-1.log"), "transcode line\n");
	});

	afterEach(async () => {
		serverConfig.paths.logs = originalLogsPath;
		await removeTree(testLogsDir);
	});

	test("packs every log file into a single zip", async () => {
		const { data, filename } = await adminLogsService.getLogBundle();

		expect(filename).toStartWith("reelvault-logs-");
		expect(Object.keys(unzipSync(data)).toSorted()).toEqual(["ffmpeg/transcode-1.log", "reelvault.log"]);
	});
});

describe("AdminService getLogs module, exclude and time filters", () => {
	let testLogsDir: string;
	let originalLogsPath: string;

	beforeEach(async () => {
		originalLogsPath = serverConfig.paths.logs;
		testLogsDir = await mkdtemp(join(tmpdir(), "reelvault-admin-logs-filters-"));
		serverConfig.paths.logs = testLogsDir;
		const entry = (time: string, module: string, msg: string, level = 30) => JSON.stringify({ level, time: Date.parse(time), module, msg });
		const lines = [
			entry("2026-10-01T10:00:00Z", "LibraryScanner", "scan started"),
			entry("2026-10-02T10:00:00Z", "LibraryScanner", "scan finished", 40),
			entry("2026-10-03T10:00:00Z", "DownloadWorker", "download failed", 50),
			"plain ffmpeg output",
		];
		await writeFile(join(testLogsDir, "reelvault.log"), `${lines.join("\n")}\n`);
	});

	afterEach(async () => {
		serverConfig.paths.logs = originalLogsPath;
		await removeTree(testLogsDir);
	});

	const messagesOf = async (query: Parameters<typeof adminLogsService.getLogs>[0]) =>
		(await adminLogsService.getLogs({ fileId: "reelvault.log", ...query })).data.map((item) => item.msg);

	test("module matches the logging module exactly and ignores case", async () => {
		expect(await messagesOf({ module: "libraryscanner" })).toEqual(["scan finished", "scan started"]);
	});

	test("exclude leaves out the named log levels", async () => {
		expect(await messagesOf({ exclude: "WARN" })).toEqual(["plain ffmpeg output", "download failed", "scan started"]);
		expect(await messagesOf({ exclude: "warn,error" })).toEqual(["plain ffmpeg output", "scan started"]);
		expect(await messagesOf({ exclude: ["warn", "error"] })).toEqual(["plain ffmpeg output", "scan started"]);
	});

	test("fields projects only the requested keys on each log line", async () => {
		const page = await adminLogsService.getLogs({ fileId: "reelvault.log", fields: "msg,levelName", limit: 1 });

		expect(page.data.map((entry) => Object.keys(entry).toSorted())).toEqual([["levelName", "msg"]]);
		expect(page.data[0]?.msg).toBe("plain ffmpeg output");
		expect(page.data[0]?.levelName).toBe("info");
	});

	test("an inverted time range is refused before reading the tail", async () => {
		await expect(
			adminLogsService.getLogs({ fileId: "reelvault.log", from: "2026-10-03T00:00:00Z", to: "2026-10-01T00:00:00Z" }),
		).rejects.toMatchObject({ category: "validation", code: "validation.invalid_date_range" });
	});

	test("from and to bound the entries by time and drop plain-text lines", async () => {
		expect(await messagesOf({ from: "2026-10-02T00:00:00Z" })).toEqual(["download failed", "scan finished"]);
		expect(await messagesOf({ to: "2026-10-01T23:59:59Z" })).toEqual(["scan started"]);
		expect(await messagesOf({ from: "2026-10-02T00:00:00Z", to: "2026-10-02T23:59:59Z" })).toEqual(["scan finished"]);
	});
});
