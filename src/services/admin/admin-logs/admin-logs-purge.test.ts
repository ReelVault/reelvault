import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serverConfig } from "@/config/server/server.config";
import { daysAgo } from "@/config/server/server.constants";
import { createDirectory, removeTree } from "@/utils/filesystem/directory.utils";
import { fileExists, writeFile } from "@/utils/filesystem/file.utils";
import { adminLogsService } from "./admin-logs.service";

describe("adminLogsService purgeOldLogs", () => {
	let testLogsDir: string;
	let originalLogsPath: string;
	let originalDebugLogPath: string;

	beforeEach(async () => {
		originalLogsPath = serverConfig.paths.logs;
		originalDebugLogPath = serverConfig.paths.debugLogFile;
		testLogsDir = await mkdtemp(join(tmpdir(), "reelvault-admin-logs-test-"));
		serverConfig.paths.logs = testLogsDir;
		await createDirectory(join(testLogsDir, "ffmpeg"));
	});

	afterEach(async () => {
		serverConfig.paths.logs = originalLogsPath;
		serverConfig.paths.debugLogFile = originalDebugLogPath;
		await removeTree(testLogsDir);
	});

	test("a dry run counts the log files a purge would remove and removes none", async () => {
		const oldLog = join(testLogsDir, "ffmpeg", "old.log");
		await writeFile(oldLog, "old logs");
		const tenDaysAgo = daysAgo(10);
		await utimes(oldLog, tenDaysAgo, tenDaysAgo);

		const result = await adminLogsService.purgeOldLogs(7, undefined, undefined, true);

		expect(result.deletedCount).toBe(1);
		expect(result.freedBytes).toBe(Buffer.byteLength("old logs"));
		expect(await fileExists(oldLog)).toBe(true);
	});

	test("purges log files older than specified retention days", async () => {
		const recentLog = join(testLogsDir, "ffmpeg", "recent.log");
		const oldLog = join(testLogsDir, "ffmpeg", "old.log");

		await writeFile(recentLog, "recent logs");
		await writeFile(oldLog, "old logs");

		const tenDaysAgo = daysAgo(10);
		await utimes(oldLog, tenDaysAgo, tenDaysAgo);

		const result = await adminLogsService.purgeOldLogs(7);

		expect(result.deletedCount).toBe(1);
		expect(result.retentionDays).toBe(7);
		expect(await fileExists(recentLog)).toBe(true);
		expect(await fileExists(oldLog)).toBe(false);
	});

	test("truncates an old active debug log instead of removing it", async () => {
		const debugLog = join(testLogsDir, "debug.log");
		serverConfig.paths.debugLogFile = debugLog;
		await writeFile(debugLog, "debug logs");

		const tenDaysAgo = daysAgo(10);
		await utimes(debugLog, tenDaysAgo, tenDaysAgo);

		const result = await adminLogsService.purgeOldLogs(7);

		expect(result.deletedCount).toBe(1);
		expect(await fileExists(debugLog)).toBe(true);
		expect((await stat(debugLog)).size).toBe(0);
	});
});
