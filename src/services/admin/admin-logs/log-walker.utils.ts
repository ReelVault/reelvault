import { join, resolve } from "node:path";

import type { Logger } from "@reelvault/sdk/common";
import { file as bunFile } from "bun";

import { serverConfig } from "@/config/server/server.config";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { errorMessage } from "@/utils/errors/domain.errors";
import { type DirectoryEntry, readDirectoryEntries } from "@/utils/filesystem/directory.utils";

export interface LogFileStats {
	size: number;
	mtime: Date;
}

/**
 * Files held open by the logger's own streams (the main log and the debug log).
 * Unlinking one would strand the stream's writes in an unlinked inode until the
 * next rotation, so purge and delete truncate these instead.
 */
export function isActiveLogFile(filePath: string): boolean {
	const resolvedPath = resolve(filePath);

	return resolvedPath === resolve(serverConfig.paths.logFile) || resolvedPath === resolve(serverConfig.paths.debugLogFile);
}

/**
 * Walks the logs tree and reports every `.log` file. `onDirectory` runs after a
 * directory's children, which is where the purge removes empty folders. The
 * walker owns the unreadable-directory policy so list and purge cannot drift.
 */
export async function walkLogFiles(
	directory: string,
	{
		logger,
		signal,
		concurrency = 1,
		includeCompressed = false,
		onFile,
		onDirectory,
	}: {
		logger: Logger;
		signal?: AbortSignal | undefined;
		concurrency?: number | undefined;
		/** Also report gzip-compressed archives (`*.log.gz`), for retention sweeps. */
		includeCompressed?: boolean | undefined;
		onFile: (filePath: string, stats: LogFileStats) => Promise<void> | void;
		onDirectory?: ((directoryPath: string) => Promise<void>) | undefined;
	},
): Promise<void> {
	let entries: DirectoryEntry[];
	try {
		entries = await readDirectoryEntries(directory);
	} catch (error) {
		logger.error("Error scanning log directory", { path: directory, error: errorMessage(error) });

		return;
	}

	await mapConcurrent(
		entries,
		concurrency,
		async (entry) => {
			signal?.throwIfAborted();
			const fullPath = join(directory, entry.name);

			if (entry.isDirectory) {
				// awaits: sequential — a directory is reported only after its files are walked
				await walkLogFiles(fullPath, { logger, signal, concurrency, includeCompressed, onFile, onDirectory });
				await onDirectory?.(fullPath);

				return;
			}

			const isLog = entry.name.endsWith(".log") || (includeCompressed && entry.name.endsWith(".log.gz"));
			if (!(entry.isFile && isLog)) return;

			const stats = await bunFile(fullPath)
				.stat()
				.catch(() => null);
			if (stats) await onFile(fullPath, stats);
		},
		signal,
	);
}
