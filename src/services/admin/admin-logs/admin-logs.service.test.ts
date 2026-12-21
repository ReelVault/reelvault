import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFile, mkdtemp, rename, stat, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { unzipSync } from "fflate";

import { serverConfig } from "@/config/server/server.config";
import { SystemResourcesService } from "@/config/system-resources.service";
import { MIB } from "@/utils/bytes/bytes.utils";
import { createDirectory, removeTree } from "@/utils/filesystem/directory.utils";

import { budgetsFromMemory } from "../../../../tests/helpers/budgets.helper";
import { adminLogsService } from "./admin-logs.service";
import { logTailCacheBudget, readLogTailLines, weighLogTailEntry } from "./tail.utils";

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

	test("parallel tail reads after an append return each appended line exactly once", async () => {
		const first = await readLogTailLines("reelvault.log");
		expect(first.lines).toHaveLength(20);

		await appendFile(logPath, `${jsonLine("line-appended-a")}${jsonLine("line-appended-b")}`);

		const entries = await Promise.all([
			readLogTailLines("reelvault.log"),
			readLogTailLines("reelvault.log"),
			readLogTailLines("reelvault.log"),
		]);

		for (const entry of entries) {
			expect(entry.lines.filter((line) => line.includes('"line-appended-a"'))).toHaveLength(1);
			expect(entry.lines.filter((line) => line.includes('"line-appended-b"'))).toHaveLength(1);
			expect(entry.lines).toHaveLength(22);
		}
		expect(entries[0]?.readOffset).toBe((await stat(logPath)).size);
	});

	test("shows only the new file after a log rotation truncates it", async () => {
		await adminLogsService.getLogs({ fileId: "reelvault.log", limit: 5 });

		await writeFile(logPath, jsonLine("fresh-after-rotation"));

		const afterRotation = await adminLogsService.getLogs({ fileId: "reelvault.log", limit: 5 });
		expect(afterRotation.data).toHaveLength(1);
		expect(afterRotation.data[0]).toMatchObject({ msg: "fresh-after-rotation" });
	});

	test("shows only the new file after a rename rotation replaces a larger file", async () => {
		await adminLogsService.getLogs({ fileId: "reelvault.log", limit: 5 });

		const archiveDir = join(testLogsDir, "2026-12-18");
		await createDirectory(archiveDir);
		await rename(logPath, join(archiveDir, "reelvault.log"));
		// The replacement is larger than the old file, so a size-only check would read from the old offset.
		await writeFile(logPath, Array.from({ length: 40 }, (_, index) => jsonLine(`rotated-${index}`)).join(""));

		const afterRotation = await adminLogsService.getLogs({ fileId: "reelvault.log", limit: 40 });
		expect(afterRotation.data).toHaveLength(40);
		expect(afterRotation.data[0]).toMatchObject({ msg: "rotated-39" });
		expect(afterRotation.data.at(-1)).toMatchObject({ msg: "rotated-0" });
	});

	test("dates a plain-text line from the log file instead of the read time", async () => {
		const writtenAt = new Date("2026-11-02T03:04:05.000Z");
		await writeFile(logPath, "ffmpeg: a line with no timestamp of its own\n");
		await utimes(logPath, writtenAt, writtenAt);

		const page = await adminLogsService.getLogs({ fileId: "reelvault.log", limit: 5 });

		expect(page.data[0]).toMatchObject({ msg: "ffmpeg: a line with no timestamp of its own", timestamp: "2026-11-02T03:04:05.000Z" });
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

	test("keeps the newest tail of a log that exceeds the archive cap instead of omitting it", async () => {
		const newestMarker = "newest-log-tail-marker\n";
		const newest = `${"x".repeat(1_800)}\n${newestMarker}`;
		await writeFile(join(testLogsDir, "reelvault.log"), newest);
		await utimes(join(testLogsDir, "reelvault.log"), new Date(Date.now() + 60_000), new Date(Date.now() + 60_000));

		const { data } = await adminLogsService.getLogBundle(undefined, 1_024);
		const entries = unzipSync(data);
		const kept = new TextDecoder().decode(entries["reelvault.log"]);
		const note = new TextDecoder().decode(entries["omitted.txt"]);

		expect(new TextEncoder().encode(kept).byteLength).toBe(1_024);
		expect(kept.endsWith(newestMarker)).toBe(true);
		expect(note).toContain("reelvault.log");
		expect(note).toContain("Omitted files:");
		expect(note).toContain("ffmpeg/transcode-1.log");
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

describe("AdminService getLogs lines parsed per query", () => {
	let testLogsDir: string;
	let originalLogsPath: string;

	beforeEach(async () => {
		originalLogsPath = serverConfig.paths.logs;
		testLogsDir = await mkdtemp(join(tmpdir(), "reelvault-admin-logs-lines-"));
		serverConfig.paths.logs = testLogsDir;
		const lines = [
			'{"level":30,"time":"2026-10-01T10:00:00.000Z","module":"Test","msg":"alpha info"}',
			'{"level":50,"time":"2026-10-01T10:01:00.000Z","module":"Test","msg":"ERROR Ünïcödé boom"}',
			'{"level":30, broken json',
			"plain error text",
			'["array","json"]',
			'"string json"',
			"",
			"   ",
			'{"level":"warn","time":"2026-10-01T10:02:00.000Z","module":"Test","msg":"string warn"}',
		];
		await writeFile(join(testLogsDir, "reelvault.log"), `${lines.join("\n")}\n`);
	});

	afterEach(async () => {
		serverConfig.paths.logs = originalLogsPath;
		await removeTree(testLogsDir);
	});

	const pageOf = async (query: Parameters<typeof adminLogsService.getLogs>[0]) =>
		adminLogsService.getLogs({ fileId: "reelvault.log", ...query });

	test("the cached tail retains raw lines only", async () => {
		const tail = await readLogTailLines("reelvault.log");

		expect(Object.keys(tail).toSorted()).toEqual(["carry", "fileId", "lines", "modifiedAtMs", "readOffset"]);
		expect(tail.lines).toEqual([
			'{"level":30,"time":"2026-10-01T10:00:00.000Z","module":"Test","msg":"alpha info"}',
			'{"level":50,"time":"2026-10-01T10:01:00.000Z","module":"Test","msg":"ERROR Ünïcödé boom"}',
			'{"level":30, broken json',
			"plain error text",
			'["array","json"]',
			'"string json"',
			'{"level":"warn","time":"2026-10-01T10:02:00.000Z","module":"Test","msg":"string warn"}',
		]);
		expect(tail.carry).toBe("");
	});

	test("empty and missing logs return an empty page", async () => {
		await writeFile(join(testLogsDir, "empty.log"), "");

		const empty = await adminLogsService.getLogs({ fileId: "empty.log", limit: 5 });
		const missing = await adminLogsService.getLogs({ fileId: "missing.log", limit: 5 });

		expect([empty.total, empty.data]).toEqual([0, []]);
		expect([missing.total, missing.data]).toEqual([0, []]);
	});

	test("a one-line log returns that line", async () => {
		await writeFile(join(testLogsDir, "one.log"), '{"level":40,"time":"2026-10-01T10:03:00.000Z","module":"Test","msg":"only warn"}\n');

		const page = await adminLogsService.getLogs({ fileId: "one.log", limit: 5 });

		expect(page.data.map((entry) => [entry.msg, entry.levelName])).toEqual([["only warn", "warn"]]);
	});

	test("malformed and non-object JSON lines read as plain entries", async () => {
		const page = await pageOf({ limit: 100 });

		expect(page.total).toBe(7);
		expect(page.data.map((entry) => [entry.msg, entry.levelName])).toEqual([
			["string warn", "warn"],
			['"string json"', "info"],
			['["array","json"]', "info"],
			["plain error text", "error"],
			['{"level":30, broken json', "info"],
			["ERROR Ünïcödé boom", "error"],
			["alpha info", "info"],
		]);
	});

	test("level filters span JSON and plain lines", async () => {
		expect((await pageOf({ level: "error", limit: 100 })).data.map((entry) => entry.msg)).toEqual([
			"plain error text",
			"ERROR Ünïcödé boom",
		]);
		expect((await pageOf({ level: "errors", limit: 100 })).data.map((entry) => entry.msg)).toEqual([
			"string warn",
			"plain error text",
			"ERROR Ünïcödé boom",
		]);
	});

	test("search ignores case and unicode in JSON and plain lines", async () => {
		expect((await pageOf({ q: "ünïCÖDÉ", limit: 100 })).data.map((entry) => entry.msg)).toEqual(["ERROR Ünïcödé boom"]);
		expect((await pageOf({ q: "PLAIN ERROR", limit: 100 })).data.map((entry) => entry.msg)).toEqual(["plain error text"]);

		const miss = await pageOf({ q: "no-hit-zzz", limit: 100 });
		expect([miss.total, miss.data]).toEqual([0, []]);
	});
});

describe("AdminService getLogs newest-lines walk", () => {
	let testLogsDir: string;
	let originalLogsPath: string;

	beforeEach(async () => {
		originalLogsPath = serverConfig.paths.logs;
		testLogsDir = await mkdtemp(join(tmpdir(), "reelvault-admin-logs-many-"));
		serverConfig.paths.logs = testLogsDir;
	});

	afterEach(async () => {
		serverConfig.paths.logs = originalLogsPath;
		await removeTree(testLogsDir);
	});

	test("only the newest ten thousand lines are walked", async () => {
		const lines = Array.from({ length: 10_500 }, (_, index) =>
			JSON.stringify({ level: index % 100 === 0 ? 50 : 30, time: "2026-10-01T10:00:00.000Z", module: "Test", msg: `line-${index}` }),
		);
		await writeFile(join(testLogsDir, "many.log"), `${lines.join("\n")}\n`);

		const page = await adminLogsService.getLogs({ fileId: "many.log", limit: 5 });

		expect(page.total).toBe(10_000);
		expect(page.data.map((entry) => entry.msg)).toEqual(["line-10499", "line-10498", "line-10497", "line-10496", "line-10495"]);

		const errors = await adminLogsService.getLogs({ fileId: "many.log", level: "error", limit: 5 });
		expect(errors.total).toBe(100);
		expect(errors.data.map((entry) => entry.msg)).toEqual(["line-10400", "line-10300", "line-10200", "line-10100", "line-10000"]);
	});
});

describe("log tail cache weight and budget", () => {
	test("weighs a tail window by its retained lines plus carry", () => {
		expect(weighLogTailEntry({ lines: ["abc", "de"], readOffset: 9, fileId: "1:2:3", carry: "x", modifiedAtMs: 0 })).toBe(364);
		expect(weighLogTailEntry({ lines: [], readOffset: 0, fileId: "", carry: "", modifiedAtMs: 0 })).toBe(256);
	});

	test("sizes the log-tail byte budget from installed RAM", () => {
		expect(budgetsFromMemory(logTailCacheBudget, [1, 2, 32])).toEqual([8 * MIB, 16 * MIB, 32 * MIB]);
		expect(logTailCacheBudget(new SystemResourcesService({ totalMemoryKiB: () => undefined }))).toBe(8 * MIB);
	});
});
