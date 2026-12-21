/**
 * Restore a database backup from the command line, for the case the admin panel
 * cannot serve: the database file is corrupt or the server does not start.
 *
 *   bun run db:restore <backup.sqlite>
 *
 * The server must be stopped (the instance lock refuses otherwise). The backup is
 * checked with SQLite's quick check before anything is touched; the current
 * database file and its sidecars are then kept beside the new one, owner-only,
 * instead of being deleted.
 */
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { rename, rm, stat } from "node:fs/promises";
import { join, resolve } from "node:path";

import { env } from "@/config/env.config";
import { RESTORE_MARKER_FILE_NAME } from "@/integrations/drizzle-orm/restore-marker.recovery";
import { deleteFile, fsyncFile, restrictToOwnerSync } from "@/utils/filesystem/file.utils";
import { acquireInstanceLock, INSTANCE_LOCK_FILE_NAME, releaseInstanceLock } from "@/utils/process/instance-lock.utils";

const DB_SIDECAR_SUFFIXES = ["-wal", "-shm", "-journal"] as const;

const [target] = process.argv.slice(2);

/** The quick-check problems of a backup file; a file SQLite cannot open is one problem, not a crash. */
function backupProblems(path: string): string[] {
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

async function fileSize(path: string): Promise<number | null> {
	try {
		return (await stat(path)).size;
	} catch {
		return null;
	}
}

/** Moves the live database and its sidecars aside under one timestamped name, owner-only. */
async function keepCurrentDatabase(dbPath: string, timestamp: string): Promise<string | null> {
	if (!existsSync(dbPath)) return null;

	const keptPath = `${dbPath}.pre-restore-${timestamp}`;
	await rename(dbPath, keptPath);
	for (const suffix of DB_SIDECAR_SUFFIXES) {
		await rename(`${dbPath}${suffix}`, `${keptPath}${suffix}`).catch(() => {
			// A sidecar may not exist; the database file itself is what was kept.
		});
	}
	restrictToOwnerSync(keptPath);

	return keptPath;
}

/**
 * A swap an interrupted restore left pending would be applied at the next boot
 * and overwrite the database this command restores. Move the marker and the
 * staged copy aside (never delete them) before the swap, so the boot finds
 * neither. A file that exists but cannot be moved aborts the restore: booting
 * with the marker still in place could undo it.
 */
async function supersedePendingRestore(dbPath: string, timestamp: string): Promise<string[]> {
	const stagedPath = `${dbPath}.restore`;
	const candidates = [
		join(env.ROOT_DIR, RESTORE_MARKER_FILE_NAME),
		stagedPath,
		...DB_SIDECAR_SUFFIXES.map((suffix) => `${stagedPath}${suffix}`),
	];
	const moved: string[] = [];
	for (const path of candidates) {
		if (!existsSync(path)) continue;
		const supersededPath = `${path}.superseded-${timestamp}`;
		await rename(path, supersededPath);
		moved.push(supersededPath);
	}

	return moved;
}

async function restore(backupPath: string): Promise<void> {
	const dbPath = join(env.ROOT_DIR, env.DB_FILE_NAME);
	if (resolve(backupPath) === resolve(dbPath)) throw new Error("The backup path is the live database; choose a backup file");

	if (!(await fileSize(backupPath))) throw new Error(`No readable backup file at ${backupPath}`);

	const problems = backupProblems(backupPath);
	if (problems.length > 0) throw new Error(`The backup failed SQLite's quick check:\n${problems.map((line) => `  - ${line}`).join("\n")}`);

	const lockPath = join(env.ROOT_DIR, INSTANCE_LOCK_FILE_NAME);
	acquireInstanceLock(lockPath);
	try {
		const timestamp = new Date().toISOString().replaceAll(/[:.]/g, "-");
		const keptPath = await keepCurrentDatabase(dbPath, timestamp);

		const stagedPath = `${dbPath}.restore-cli`;
		let superseded: string[] = [];
		try {
			await Bun.write(stagedPath, Bun.file(backupPath));
			restrictToOwnerSync(stagedPath);
			await fsyncFile(stagedPath);
			superseded = await supersedePendingRestore(dbPath, timestamp);
			await rename(stagedPath, dbPath);
		} catch (error) {
			await deleteFile(stagedPath);
			const keptNote = keptPath ? ` The previous database is at ${keptPath}.` : "";
			throw new Error(`Restore failed: ${error instanceof Error ? error.message : String(error)}.${keptNote}`, { cause: error });
		}
		// Sidecars of a database that no longer exists would be applied to the restored one.
		for (const suffix of DB_SIDECAR_SUFFIXES) {
			await rm(`${dbPath}${suffix}`, { force: true });
		}

		console.log(`Database restored from ${backupPath}`);
		if (keptPath) console.log(`The previous database was kept at ${keptPath}`);
		if (superseded.length > 0) console.log(`An unfinished restore was superseded and kept at:\n  ${superseded.join("\n  ")}`);
		console.log("Start the server again.");
	} finally {
		releaseInstanceLock(lockPath);
	}
}

try {
	if (!target) throw new Error("Usage: db:restore <backup.sqlite>");
	await restore(target);
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = 1;
}
