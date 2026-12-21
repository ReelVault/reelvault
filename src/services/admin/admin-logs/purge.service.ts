import { readdir, readFile, rename, rmdir, truncate, unlink, utimes, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";

import { file as bunFile } from "bun";

import { serverConfig } from "@/config/server/server.config";
import { DAY } from "@/config/server/server.constants";
import { isActiveLogFile, walkLogFiles } from "@/services/admin/admin-logs/log-walker.utils";
import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { throwIfAborted } from "@/utils/async/cancellation.utils";
import { directoryExists } from "@/utils/filesystem/directory.utils";
import { fileExists } from "@/utils/filesystem/file.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";
import { isFiniteNumber } from "@/utils/types/type.utils";

import { adminLogsLog } from "./admin-logs.logger";

const gzipAsync = promisify(gzip);
/** Rotated archives older than this are compressed in place by the daily log cleanup. */
export const LOG_ARCHIVE_COMPRESSION_AGE_DAYS = 7;

/** Reduces disk use of old rotated log archives by gzipping `.log` files older than the configured age. */
export async function compressOldLogArchives(signal?: AbortSignal, ageDays: number = LOG_ARCHIVE_COMPRESSION_AGE_DAYS) {
	return await runSafely(
		adminLogsLog,
		"compressOldLogArchives",
		async () => {
			throwIfAborted(signal);
			const logsDir = serverConfig.paths.logs;
			if (!(await directoryExists(logsDir))) return { scannedCount: 0, compressedCount: 0, freedBytes: 0 };

			const cutoffMs = Date.now() - ageDays * DAY;
			let scannedCount = 0;
			let compressedCount = 0;
			let freedBytes = 0;
			await walkLogFiles(logsDir, {
				logger: adminLogsLog.logger,
				signal,
				onFile: async (fullPath, stats) => {
					scannedCount++;
					if (stats.mtime.getTime() >= cutoffMs || isActiveLogFile(fullPath)) return;
					const result = await compressLogArchive(fullPath, stats.size, stats.mtime, signal);
					if (!result.compressed) return;
					compressedCount++;
					freedBytes += result.freedBytes;
				},
			});

			return { scannedCount, compressedCount, freedBytes };
		},
		{ errorMessage: "Failed to compress old log archives" },
	);
}

async function compressLogArchive(
	fullPath: string,
	originalBytes: number,
	originalMtime: Date,
	signal?: AbortSignal,
): Promise<{ compressed: boolean; freedBytes: number }> {
	const targetPath = `${fullPath}.gz`;
	const tempPath = `${targetPath}.tmp`;
	try {
		if (await fileExists(targetPath)) return { compressed: false, freedBytes: 0 };
		throwIfAborted(signal);
		const source = await readFile(fullPath);
		const compressed = await gzipAsync(source, { level: 1 });
		// awaits: sequential — the temp file is written, renamed, aged, then the original removed
		await writeFile(tempPath, compressed, { mode: 0o600 });
		await rename(tempPath, targetPath);
		await utimes(targetPath, originalMtime, originalMtime);
		await unlink(fullPath);

		return { compressed: true, freedBytes: Math.max(0, originalBytes - compressed.byteLength) };
	} catch (error) {
		await unlink(tempPath).catch(() => null);
		adminLogsLog.logger.warn("Failed to compress old log archive", { path: fullPath, error: error });

		return { compressed: false, freedBytes: 0 };
	}
}

/** Settings shared by every directory visited during one log purge pass. */
interface LogPurgeScope {
	logsDir: string;
	cutoffMs: number;
	signal: AbortSignal | undefined;
	dryRun: boolean;
}

/**
 * Deletes log files older than the retention window (the active log is truncated instead of unlinked). A dry run
 * counts what would go without touching anything. Records one audit entry when a real run removed files.
 */
export async function purgeOldLogs(
	retentionDays?: number,
	context?: AdminAuditContext,
	signal?: AbortSignal,
	dryRun = false,
): Promise<{ scannedCount: number; deletedCount: number; freedBytes: number; retentionDays: number }> {
	return await runSafely(
		adminLogsLog,
		"purgeOldLogs",
		async () => {
			throwIfAborted(signal);
			const days =
				retentionDays && isFiniteNumber(retentionDays) && retentionDays >= 1
					? Math.floor(retentionDays)
					: serverConfig.paths.logsRetentionDays;

			const cutoffMs = Date.now() - days * DAY;
			const logsDir = serverConfig.paths.logs;

			if (!(await directoryExists(logsDir))) {
				return { scannedCount: 0, deletedCount: 0, freedBytes: 0, retentionDays: days };
			}

			const stats = await cleanLogDirectory(logsDir, { logsDir, cutoffMs, signal, dryRun });

			if (!dryRun && context?.actorUserId && stats.deletedCount > 0) {
				recordAuditSafe(
					{
						action: "delete",
						resourceType: "log_files_cleanup",
						resourceId: "system_logs",
						after: {
							scannedCount: stats.scannedCount,
							deletedCount: stats.deletedCount,
							freedBytes: stats.freedBytes,
							retentionDays: days,
						},
						context,
					},
					adminLogsLog.logger,
				);
			}

			return { scannedCount: stats.scannedCount, deletedCount: stats.deletedCount, freedBytes: stats.freedBytes, retentionDays: days };
		},
		{ errorMessage: "Failed to purge old log files" },
	);
}

/** Removes a purged sub-directory once the last log file in it is gone. */
async function removeEmptyDirectory(fullPath: string, logsDir: string, dryRun: boolean): Promise<void> {
	try {
		if (fullPath === logsDir || dryRun) return;

		const remaining = await readdir(fullPath);
		if (remaining.length === 0) await rmdir(fullPath);
	} catch {
		// intentionally empty
	}
}

async function cleanLogDirectory(
	currentDir: string,
	scope: LogPurgeScope,
): Promise<{ scannedCount: number; deletedCount: number; freedBytes: number }> {
	const { logsDir, cutoffMs, signal, dryRun } = scope;
	let scannedCount = 0;
	let deletedCount = 0;
	let freedBytes = 0;

	await walkLogFiles(currentDir, {
		logger: adminLogsLog.logger,
		signal,
		includeCompressed: true,
		onFile: async (fullPath) => {
			scannedCount++;
			const result = await purgeSingleLogFile(fullPath, cutoffMs, dryRun);
			if (result.deleted) {
				deletedCount++;
				freedBytes += result.bytes;
			}
		},
		onDirectory: async (directoryPath) => await removeEmptyDirectory(directoryPath, logsDir, dryRun),
	});

	return { scannedCount, deletedCount, freedBytes };
}

async function purgeSingleLogFile(fullPath: string, cutoffMs: number, dryRun = false): Promise<{ deleted: boolean; bytes: number }> {
	try {
		const stats = await bunFile(fullPath).stat();
		if (stats.mtime.getTime() >= cutoffMs) return { deleted: false, bytes: 0 };
		if (dryRun) return { deleted: true, bytes: stats.size };

		const resolvedPath = resolve(fullPath);
		if (isActiveLogFile(resolvedPath)) {
			await truncate(resolvedPath, 0);
		} else {
			await bunFile(resolvedPath).delete();
		}

		return { deleted: true, bytes: stats.size };
	} catch (error) {
		adminLogsLog.logger.warn("Failed to purge old log file", { path: fullPath, error: error });

		return { deleted: false, bytes: 0 };
	}
}
