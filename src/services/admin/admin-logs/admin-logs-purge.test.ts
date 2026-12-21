import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp, stat, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";

import { serverConfig } from "@/config/server/server.config";
import { daysAgo } from "@/config/server/server.constants";
import { systemSettingsStore } from "@/config/system-settings.store";
import { createDirectory, removeTree } from "@/utils/filesystem/directory.utils";
import { fileExists, writeFile } from "@/utils/filesystem/file.utils";
import { cleanupLogsWorker } from "@/workers/definitions/system/cleanup-logs.worker";

import { noopLogger } from "../../../../tests/helpers/logger.helper";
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
		systemSettingsStore.clearRuntimeValues();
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

	test("compresses rotated archives older than seven days and leaves recent logs untouched", async () => {
		const oldLog = join(testLogsDir, "ffmpeg", "old.log");
		const recentLog = join(testLogsDir, "ffmpeg", "recent.log");
		await writeFile(oldLog, "old logs");
		await writeFile(recentLog, "recent logs");
		const tenDaysAgo = daysAgo(10);
		await utimes(oldLog, tenDaysAgo, tenDaysAgo);

		const result = await adminLogsService.compressOldLogArchives();

		expect(result).toMatchObject({ compressedCount: 1 });
		expect(await fileExists(oldLog)).toBe(false);
		expect(await fileExists(recentLog)).toBe(true);
		const compressed = await Bun.file(`${oldLog}.gz`).arrayBuffer();
		expect(gunzipSync(new Uint8Array(compressed)).toString()).toBe("old logs");
		expect((await stat(`${oldLog}.gz`)).mtime.getTime()).toBe(tenDaysAgo.getTime());
	});

	test("the daily cleanup worker compresses old archives before applying retention", async () => {
		systemSettingsStore.setRuntimeValue("system.logs.retentionDays", 30);
		const oldLog = join(testLogsDir, "ffmpeg", "old.log");
		await writeFile(oldLog, "old logs");
		const tenDaysAgo = daysAgo(10);
		await utimes(oldLog, tenDaysAgo, tenDaysAgo);

		const result = await cleanupLogsWorker.handler({
			taskId: "task-1",
			workerId: "clean-up-logs",
			operationId: "operation-1",
			data: undefined,
			attempt: 1,
			signal: new AbortController().signal,
			updateProgress: () => Promise.resolve(),
			extendTimeout: () => undefined,
			logger: noopLogger(),
		});

		expect(result).toMatchObject({ success: true, compressedLogsCount: 1 });
		expect(await fileExists(oldLog)).toBe(false);
		expect(await fileExists(`${oldLog}.gz`)).toBe(true);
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
