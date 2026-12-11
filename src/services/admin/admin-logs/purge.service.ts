import { readdir, rmdir, truncate } from "node:fs/promises";
import { resolve } from "node:path";
import { file as bunFile } from "bun";
import { serverConfig } from "@/config/server/server.config";
import { DAY } from "@/config/server/server.constants";
import { walkLogFiles } from "@/services/admin/admin-logs/log-walker.utils";
import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { throwIfAborted } from "@/utils/async/cancellation.utils";
import { directoryExists } from "@/utils/filesystem/directory.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";
import { isFiniteNumber } from "@/utils/types/type.utils";
import { adminLogsLog } from "./admin-logs.logger";

/** Settings shared by every directory visited during one log purge pass. */
interface LogPurgeScope {
	logsDir: string;
	cutoffMs: number;
	mainLogPath: string | null;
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

			const mainLogPath = serverConfig.paths.logFile ? resolve(serverConfig.paths.logFile) : null;
			const stats = await cleanLogDirectory(logsDir, { logsDir, cutoffMs, mainLogPath, signal, dryRun });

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
	const { logsDir, cutoffMs, mainLogPath, signal, dryRun } = scope;
	let scannedCount = 0;
	let deletedCount = 0;
	let freedBytes = 0;

	await walkLogFiles(currentDir, {
		logger: adminLogsLog.logger,
		signal,
		onFile: async (fullPath) => {
			scannedCount++;
			const result = await purgeSingleLogFile(fullPath, cutoffMs, mainLogPath, dryRun);
			if (result.deleted) {
				deletedCount++;
				freedBytes += result.bytes;
			}
		},
		onDirectory: async (directoryPath) => await removeEmptyDirectory(directoryPath, logsDir, dryRun),
	});

	return { scannedCount, deletedCount, freedBytes };
}

async function purgeSingleLogFile(
	fullPath: string,
	cutoffMs: number,
	mainLogPath: string | null,
	dryRun = false,
): Promise<{ deleted: boolean; bytes: number }> {
	try {
		const stats = await bunFile(fullPath).stat();
		if (stats.mtime.getTime() >= cutoffMs) return { deleted: false, bytes: 0 };
		if (dryRun) return { deleted: true, bytes: stats.size };

		const resolvedPath = resolve(fullPath);
		if (mainLogPath && resolvedPath === mainLogPath) {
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
