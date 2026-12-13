// blocks: ok-file — reads and writes a few bytes of the pid file, only at boot and shutdown
import { closeSync, mkdirSync, openSync, readSync, unlinkSync, writeSync } from "node:fs";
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

function writeLockPid(lockPath: string, pid: number, flag: "wx" | "w"): void {
	const fd = openSync(lockPath, flag);
	try {
		writeSync(fd, `${pid}\n`);
	} finally {
		closeSync(fd);
	}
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
 * A clean start creates the file exclusively (`wx`) with the current pid. A
 * file left by a dead process (the recorded pid no longer answers signal 0,
 * or no readable pid was recorded) is taken over by rewriting it. A file
 * recording a live foreign pid refuses the start. A file recording this
 * process's own pid is re-entrant, so an in-process restart never locks
 * itself out.
 */
export function acquireInstanceLock(lockPath: string, options: InstanceLockOptions = {}): void {
	const pid = options.pid ?? process.pid;
	const isProcessAlive = options.isProcessAlive ?? defaultIsProcessAlive;

	mkdirSync(dirname(lockPath), { recursive: true });
	try {
		writeLockPid(lockPath, pid, "wx");

		return;
	} catch (error) {
		if (fsErrorCode(error) !== "EEXIST") throw error;
	}

	const existingPid = readLockPid(lockPath);
	if (existingPid === pid) return;
	if (existingPid !== null && isProcessAlive(existingPid)) {
		throw new DomainError(
			"conflict",
			`Another ReelVault server instance (pid ${existingPid}) already holds the instance lock at ${lockPath}; stop that process first, or remove the lock file if it is stale`,
			{ code: "instance.already_running", params: { pid: existingPid, lockPath } },
		);
	}

	writeLockPid(lockPath, pid, "w");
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
