import { rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { FS_STAT_TIMEOUT_MS } from "@/config/server/server.constants";
import { hashFileStream } from "@/utils/filesystem/file-hash.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { acquireInstanceLock, INSTANCE_LOCK_FILE_NAME, releaseInstanceLock } from "@/utils/process/instance-lock.utils";
import { isNonEmptyString, isRecord } from "@/utils/types/type.utils";

/**
 * Written by the restore service just before the detached database swap and
 * consumed at boot by `readRestoreMarker`. Its name is part of the on-disk
 * contract between those two processes.
 */
export const RESTORE_MARKER_FILE_NAME = "database-restore.marker.json";

const logger = createLogger("RestoreRecovery");

interface PendingSwapMarker {
	path: string;
	restoredSha256?: string | undefined;
}

/** The fields a marker must carry for a swap that may still be pending; anything else is left to the boot report. */
function pendingSwapMarker(parsed: unknown): PendingSwapMarker | null {
	if (!isRecord(parsed) || parsed.outcome !== "pending" || !isNonEmptyString(parsed.path)) return null;
	if (parsed.restoredSha256 !== undefined && !isNonEmptyString(parsed.restoredSha256)) return null;

	return { path: parsed.path, restoredSha256: parsed.restoredSha256 };
}

/**
 * Completes a database restore whose detached swap never ran, before anything
 * opens the database. In a container the helper that waits for the old process
 * exit is killed with the PID namespace, leaving the staged copy and a pending
 * marker after a restart; swapping here makes the restore land on the next
 * boot instead of being reported failed. The staged copy is swapped only when
 * it still matches the hash the marker recorded. Returns whether it swapped.
 */
export async function recoverPendingRestoreSwap(rootDir: string, dbFileName: string): Promise<boolean> {
	const markerPath = join(rootDir, RESTORE_MARKER_FILE_NAME);
	const markerFile = Bun.file(markerPath);
	if (!(await markerFile.exists())) return false;

	let parsed: unknown;
	try {
		parsed = JSON.parse(await markerFile.text());
	} catch (error) {
		logger.warn("Could not read the pending database restore marker; leaving it for the boot report", { error });

		return false;
	}
	const pending = pendingSwapMarker(parsed);
	if (!pending) return false;

	const targetPath = join(rootDir, dbFileName);
	if (resolve(pending.path) !== resolve(targetPath)) {
		logger.warn("A pending database restore marker names another database path; not swapping", {
			markerPath: pending.path,
			targetPath,
		});

		return false;
	}

	const stagedPath = `${targetPath}.restore`;
	const stagedFile = Bun.file(stagedPath);
	if (!(await stagedFile.exists())) return false;

	// Never install bytes the marker cannot identify: an old marker without the
	// staged hash is left to the boot report instead of being swapped blindly.
	if (pending.restoredSha256 === undefined) {
		logger.warn("A pending database restore marker has no staged hash; refusing to swap an unverifiable database", { stagedPath });

		return false;
	}
	const { sha256 } = await hashFileStream(stagedPath, { readTimeoutMs: FS_STAT_TIMEOUT_MS, normalizeFirstChunk: true });
	if (sha256 !== pending.restoredSha256) {
		logger.warn("The staged database does not match the pending restore marker; keeping the live database", { stagedPath });

		return false;
	}

	// A live server owns the swap; a second process must never replace the file
	// under it. The lock is re-entrant for this process, so the later boot acquire
	// still succeeds, and it is released again once the swap is decided.
	const lockPath = join(rootDir, INSTANCE_LOCK_FILE_NAME);
	try {
		acquireInstanceLock(lockPath);
	} catch (error) {
		logger.warn("Another instance is running; not completing the pending restore swap", { error });

		return false;
	}
	try {
		try {
			await rename(stagedPath, targetPath);
		} catch (error) {
			// The live database stays whole; the boot report still sees the pending marker.
			logger.warn("Could not complete the pending database restore swap", { stagedPath, targetPath, error });

			return false;
		}
		// These sidecars describe the database that was just replaced; next to the restored file they would corrupt it.
		for (const suffix of ["-wal", "-shm", "-journal"]) {
			try {
				await rm(`${targetPath}${suffix}`, { force: true });
			} catch (error) {
				logger.warn("Could not remove a sidecar of the replaced database", { suffix, targetPath, error });
			}
		}
	} finally {
		releaseInstanceLock(lockPath);
	}
	logger.info("Completed a pending database restore swap at boot", { targetPath });

	return true;
}
