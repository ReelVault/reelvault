// blocks: ok-file — reads and writes a few bytes of the pid file, only at boot and shutdown
import { closeSync, linkSync, mkdirSync, openSync, readSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { DomainError, fsErrorCode } from "@/utils/errors/domain.errors";

/** File recorded in the server data directory while an instance is running. */
export const INSTANCE_LOCK_FILE_NAME = "reelvault.pid";

const LOCK_FILE_READ_BYTES = 64;
const RECORDED_PID_REGEX = /^\d+$/;

export interface InstanceLockOptions {
	/** pid recorded in the lock file; defaults to this process. Injected by tests. */
	pid?: number | undefined;
	/** Liveness probe for a recorded pid; defaults to signalling pid 0. Injected by tests. */
	isProcessAlive?: ((pid: number) => boolean) | undefined;
}

/**
 * `kill(pid, 0)` sends no signal: it succeeds when the process exists, throws
 * `EPERM` when it exists under another user, and `ESRCH` when it is gone.
 */
function defaultIsProcessAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);

		return true;
	} catch (error) {
		return fsErrorCode(error) === "EPERM";
	}
}

function unlinkIfExists(path: string): void {
	try {
		unlinkSync(path);
	} catch (error) {
		if (fsErrorCode(error) !== "ENOENT") throw error;
	}
}

/** Writes the complete pid to a private temp file, then links it into place: only one creator wins and readers never see a partial file. */
function createLockAtomically(lockPath: string, pid: number): boolean {
	const tempPath = `${lockPath}.${pid}.${Bun.randomUUIDv7()}.tmp`;
	try {
		const fd = openSync(tempPath, "wx");
		try {
			writeSync(fd, `${pid}\n`);
		} finally {
			closeSync(fd);
		}
		try {
			linkSync(tempPath, lockPath);

			return true;
		} catch (error) {
			if (fsErrorCode(error) === "EEXIST") return false;
			throw error;
		}
	} finally {
		unlinkIfExists(tempPath);
	}
}

function throwLockHeld(lockPath: string, pid: number): never {
	throw new DomainError(
		"conflict",
		`Another ReelVault server instance (pid ${pid}) already holds the instance lock at ${lockPath}; stop that process first, or remove the lock file if it is stale`,
		{ code: "instance.already_running", params: { pid, lockPath } },
	);
}

/** Puts back a lock file another process created between our stale read and rename; a competing lock that already exists stays. */
function restoreQuarantinedLock(quarantinePath: string, lockPath: string): void {
	try {
		linkSync(quarantinePath, lockPath);
	} catch (error) {
		if (fsErrorCode(error) !== "EEXIST") throw error;
	}
	unlinkIfExists(quarantinePath);
}

/** The pid recorded in the lock file, or null when it is missing or holds no pid. */
function readLockPid(lockPath: string): number | null {
	let fd: number;
	try {
		fd = openSync(lockPath, "r");
	} catch (error) {
		if (fsErrorCode(error) === "ENOENT") return null;
		throw error;
	}

	try {
		const buffer = Buffer.alloc(LOCK_FILE_READ_BYTES);
		const bytesRead = readSync(fd, buffer, 0, LOCK_FILE_READ_BYTES, 0);
		const recorded = buffer.toString("utf8", 0, bytesRead).trim();
		if (!RECORDED_PID_REGEX.test(recorded)) return null;

		const pid = Number.parseInt(recorded, 10);

		return pid > 0 && Number.isSafeInteger(pid) ? pid : null;
	} finally {
		closeSync(fd);
	}
}

/**
 * Takes the single-instance lock for this process.
 *
 * A clean start links a complete pid file into place exclusively. A file left
 * by a dead process (the recorded pid no longer answers signal 0, or no
 * readable pid was recorded) is taken over by atomically renaming it to a
 * private quarantine and creating the new lock exclusively, so two processes
 * starting after a crash cannot both take it over. A file recording a live
 * foreign pid refuses the start. A file recording this process's own pid is
 * re-entrant, so an in-process restart never locks itself out.
 */
export function acquireInstanceLock(lockPath: string, options: InstanceLockOptions = {}): void {
	const pid = options.pid ?? process.pid;
	const isProcessAlive = options.isProcessAlive ?? defaultIsProcessAlive;

	mkdirSync(dirname(lockPath), { recursive: true });
	for (;;) {
		if (createLockAtomically(lockPath, pid)) return;

		const existingPid = readLockPid(lockPath);
		if (existingPid === pid) return;
		if (existingPid !== null && isProcessAlive(existingPid)) throwLockHeld(lockPath, existingPid);

		const quarantinePath = `${lockPath}.${pid}.${Bun.randomUUIDv7()}.stale`;
		try {
			renameSync(lockPath, quarantinePath);
		} catch (error) {
			if (fsErrorCode(error) === "ENOENT") continue;
			throw error;
		}
		const grabbedPid = readLockPid(quarantinePath);
		if (grabbedPid !== existingPid) {
			restoreQuarantinedLock(quarantinePath, lockPath);
			continue;
		}
		unlinkIfExists(quarantinePath);
	}
}

/**
 * Releases the lock, but only when the file still records this process's pid —
 * a lock another instance has taken over is never deleted. A missing file is
 * not an error. Callers run this on graceful shutdown only; a crash leaves
 * the file behind and the next start takes it over as stale.
 */
export function releaseInstanceLock(lockPath: string, options: InstanceLockOptions = {}): void {
	const pid = options.pid ?? process.pid;

	if (readLockPid(lockPath) !== pid) return;

	try {
		unlinkSync(lockPath);
	} catch (error) {
		if (fsErrorCode(error) !== "ENOENT") throw error;
	}
}
