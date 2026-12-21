import { Database } from "bun:sqlite";
import { copyFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { FS_STAT_TIMEOUT_MS } from "@/config/server/server.constants";
import { hashFileStream } from "@/utils/filesystem/file-hash.utils";
import { fsyncFile, restrictToOwnerSync, writeFileAtomic } from "@/utils/filesystem/file.utils";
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

/**
 * The database could not be opened at all: when the on-disk marker names a
 * pre-restore safety copy, rewrite it as a revert request so the restart brings
 * the previous database back instead of looping on the broken one. Runs before
 * the connection exists; the next start performs the swap.
 * Returns whether the request was written.
 */
export async function requestRevertOnOpenFailure(rootDir: string, dbFileName: string): Promise<boolean> {
	const markerPath = join(rootDir, RESTORE_MARKER_FILE_NAME);
	const markerFile = Bun.file(markerPath);
	if (!(await markerFile.exists())) return false;

	let parsed: unknown;
	try {
		parsed = JSON.parse(await markerFile.text());
	} catch {
		// An unreadable marker is left for the boot report, which owns its message.
		return false;
	}
	if (!isRecord(parsed) || parsed.revertRequested === true || parsed.reverted === true || parsed.revertFailed === true) return false;
	if (!(isNonEmptyString(parsed.path) && isNonEmptyString(parsed.preRestoreBackupPath))) return false;
	if (resolve(parsed.path) !== resolve(join(rootDir, dbFileName))) return false;

	try {
		await writeFile(markerPath, `${JSON.stringify({ ...parsed, revertRequested: true })}\n`, { mode: 0o600 });

		return true;
	} catch (error) {
		logger.error("Could not record the restore revert request after a database open failure", { error });

		return false;
	}
}

interface RevertRequest {
	path: string;
	preRestoreBackupPath: string;
	marker: Record<string, unknown>;
}

/** The revert fields a marker must carry; anything else is left to the boot report. */
function requestedRevert(parsed: unknown): RevertRequest | null {
	if (!isRecord(parsed) || parsed.revertRequested !== true || parsed.revertFailed === true) return null;
	if (!(isNonEmptyString(parsed.path) && isNonEmptyString(parsed.preRestoreBackupPath))) return null;

	return { path: parsed.path, preRestoreBackupPath: parsed.preRestoreBackupPath, marker: parsed };
}

/**
 * SQLite's quick-check problems of a file about to be installed, or `[]` when
 * it reads cleanly. The marker names the pre-restore copy by path only, so the
 * bytes are checked here before they replace a database; a file SQLite cannot
 * open is one problem, not a crash.
 */
function databaseFileProblems(path: string): string[] {
	let db: Database;
	try {
		db = new Database(path, { readonly: true });
	} catch (error) {
		return [`cannot be opened: ${error instanceof Error ? error.message : String(error)}`];
	}
	try {
		return db
			.query("PRAGMA quick_check")
			.values()
			.map((row) => String(row[0]))
			.filter((line) => line !== "ok");
	} catch (error) {
		return [`cannot be read: ${error instanceof Error ? error.message : String(error)}`];
	} finally {
		db.close();
	}
}

/**
 * Swaps the pre-restore safety copy back when the previous boot proved the restored
 * database cannot start. Runs before the database is opened, exactly like
 * {@link recoverPendingRestoreSwap}, and rewrites the marker as `reverted`: the boot
 * report still names the failed restore, and a second failure never reverts again
 * (the loop guard). The restored copy is kept beside the database for diagnosis.
 * The safety copy is quick-checked first: installing corrupt bytes would replace the
 * only remaining copy of the restored database with a database that cannot open.
 */
export async function recoverRequestedRestoreRevert(rootDir: string, dbFileName: string): Promise<boolean> {
	const markerPath = join(rootDir, RESTORE_MARKER_FILE_NAME);
	const markerFile = Bun.file(markerPath);
	if (!(await markerFile.exists())) return false;

	let parsed: unknown;
	try {
		parsed = JSON.parse(await markerFile.text());
	} catch {
		// An unreadable marker is left for the boot report, which owns its message.
		return false;
	}
	const revert = requestedRevert(parsed);
	if (!revert) return false;

	const targetPath = join(rootDir, dbFileName);
	if (resolve(revert.path) !== resolve(targetPath)) {
		logger.warn("A restore revert marker names another database path; not reverting", { markerPath: revert.path, targetPath });

		return false;
	}

	if (!(await Bun.file(revert.preRestoreBackupPath).exists())) {
		logger.error("The pre-restore backup named by the revert marker is missing; leaving the database untouched", {
			preRestoreBackupPath: revert.preRestoreBackupPath,
		});
		// Drop the request: retrying it on every boot would bury the real failure.
		await rm(markerPath, { force: true });

		return false;
	}

	const problems = databaseFileProblems(revert.preRestoreBackupPath);
	if (problems.length > 0) {
		logger.error("The pre-restore backup is corrupt; refusing to install it over the restored database", {
			preRestoreBackupPath: revert.preRestoreBackupPath,
			problems: problems.slice(0, 5),
		});
		// Terminal: a corrupt copy never becomes good by retrying, and every boot
		// would pay a full quick check of it. The boot report still names it.
		// Not durable on purpose: nothing was installed, so a lost marker only makes the
		// next boot refuse the same corrupt copy again - it can never install it.
		await writeFile(markerPath, `${JSON.stringify({ ...revert.marker, revertRequested: false, revertFailed: true })}\n`, {
			mode: 0o600,
		}).catch((markerError: unknown) =>
			logger.error("Could not record the failed revert after a corrupt pre-restore backup", { error: markerError }),
		);

		return false;
	}

	const lockPath = join(rootDir, INSTANCE_LOCK_FILE_NAME);
	try {
		acquireInstanceLock(lockPath);
	} catch (error) {
		logger.warn("Another instance is running; not reverting the restored database", { error });

		return false;
	}
	const failedPath = `${targetPath}.restore-failed`;
	let swapped = false;
	try {
		// awaits: sequential — the stale failed copy must be gone before the restored file moves onto its name
		await rm(failedPath, { force: true });
		// Keep the restored copy for diagnosis instead of deleting the evidence.
		await rename(targetPath, failedPath);
		try {
			await copyFile(revert.preRestoreBackupPath, targetPath);
			restrictToOwnerSync(targetPath);
			// The marker below is terminal: the bytes must be on disk before it can claim the revert.
			await fsyncFile(targetPath);
			swapped = true;
		} catch (error) {
			// A half-finished revert is worse than none: put the restored database back.
			await rename(failedPath, targetPath).catch((renameError: unknown) =>
				logger.error("Could not put the restored database back after a failed revert", { error: renameError }),
			);
			throw error;
		}
		// These sidecars describe the database that was just replaced; next to the reverted file they would corrupt it.
		for (const suffix of ["-wal", "-shm", "-journal"]) {
			await rm(`${targetPath}${suffix}`, { force: true });
		}
		// Durable, and after the copied bytes: its directory fsync also settles the restore renames above.
		await writeFileAtomic(markerPath, `${JSON.stringify({ ...revert.marker, revertRequested: false, reverted: true })}\n`, {
			durable: true,
			chmod: 0o600,
		});
		logger.info("The restored database would not start; swapped the pre-restore backup back", {
			preRestoreBackupPath: revert.preRestoreBackupPath,
			failedCopy: failedPath,
		});

		return true;
	} catch (error) {
		logger.error("Could not revert to the pre-restore backup", { error });
		// One attempt per request: a permanent failure must not restart-loop.
		await writeFileAtomic(
			markerPath,
			`${JSON.stringify({ ...revert.marker, revertRequested: false, ...(swapped ? { reverted: true } : {}) })}\n`,
			{
				durable: true,
				chmod: 0o600,
			},
		).catch((markerError: unknown) => logger.error("Could not clear the revert request after a failed revert", { error: markerError }));

		return false;
	} finally {
		releaseInstanceLock(lockPath);
	}
}
