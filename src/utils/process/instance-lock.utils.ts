// blocks: ok-file — reads and writes a few bytes of the pid file, only at boot and shutdown
import {
	closeSync,
	fstatSync,
	linkSync,
	lstatSync,
	mkdirSync,
	openSync,
	readdirSync,
	readSync,
	renameSync,
	statSync,
	unlinkSync,
	utimesSync,
	writeSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";

import { DomainError, fsErrorCode } from "@/utils/errors/domain.errors";

/** File recorded in the server data directory while an instance is running. */
export const INSTANCE_LOCK_FILE_NAME = "reelvault.pid";

const LOCK_FILE_READ_BYTES = 64;
const RECORDED_PID_REGEX = /^\d+$/;
/** Scratch pid files left by a crash in the middle of a takeover are swept once they are this old. */
const STALE_LOCK_SCRATCH_AGE_MS = 60 * 60 * 1000;

interface LockIdentity {
	dev: number;
	ino: number;
}

interface LockSnapshot {
	pid: number | null;
	identity: LockIdentity;
}

function sameIdentity(left: LockIdentity, right: LockIdentity): boolean {
	return left.dev === right.dev && left.ino === right.ino;
}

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
function createLockAtomically(lockPath: string, pid: number): LockIdentity | null {
	const tempPath = `${lockPath}.${pid}.${Bun.randomUUIDv7()}.tmp`;
	try {
		const fd = openSync(tempPath, "wx");
		let identity: LockIdentity;
		try {
			writeSync(fd, `${pid}\n`);
			const stats = fstatSync(fd);
			identity = { dev: stats.dev, ino: stats.ino };
		} finally {
			closeSync(fd);
		}
		try {
			linkSync(tempPath, lockPath);

			return identity;
		} catch (error) {
			if (fsErrorCode(error) === "EEXIST") return null;
			throw error;
		}
	} finally {
		unlinkIfExists(tempPath);
	}
}

function statIdentity(path: string): LockIdentity | null {
	try {
		const stats = statSync(path);

		return { dev: stats.dev, ino: stats.ino };
	} catch (error) {
		if (fsErrorCode(error) === "ENOENT") return null;
		throw error;
	}
}

/** Sweeps scratch pid files a crashed takeover left beside the lock, leaving fresh ones to their owner. */
function sweepStaleLockFiles(lockPath: string, now = Date.now()): void {
	const directory = dirname(lockPath);
	const prefix = `${basename(lockPath)}.`;
	let entries: string[];
	try {
		entries = readdirSync(directory);
	} catch (error) {
		if (fsErrorCode(error) === "ENOENT") return;
		throw error;
	}

	for (const name of entries) {
		if (!name.startsWith(prefix)) continue;
		if (!(name.endsWith(".tmp") || name.endsWith(".stale"))) continue;
		const candidate = join(directory, name);
		try {
			const stats = lstatSync(candidate);
			if (!stats.isFile() || now - stats.mtimeMs < STALE_LOCK_SCRATCH_AGE_MS) continue;
			unlinkIfExists(candidate);
		} catch (error) {
			if (fsErrorCode(error) === "ENOENT") continue;
			// Best-effort cleanup: a leftover scratch file never blocks startup.
		}
	}
}

function throwLockHeld(lockPath: string, pid: number): never {
	throw new DomainError(
		"conflict",
		`Another ReelVault server instance (pid ${pid}) already holds the instance lock at ${lockPath}; stop that process first, or remove the lock file if it is stale`,
		{ code: "instance.already_running", params: { pid, lockPath } },
	);
}

/**
 * Puts back a lock file another process created between our stale read and rename.
 * A competing lock that already owns the path stays, and the quarantined copy is
 * kept for the age-gated sweep instead of being deleted while its owner may still
 * consider it held.
 */
export function restoreQuarantinedLock(quarantinePath: string, lockPath: string): boolean {
	try {
		linkSync(quarantinePath, lockPath);
	} catch (error) {
		if (fsErrorCode(error) !== "EEXIST") throw error;

		return false;
	}
	unlinkIfExists(quarantinePath);

	return true;
}

/** The pid and file identity recorded in the lock file, or null when it is missing. */
function readLockSnapshot(lockPath: string): LockSnapshot | null {
	let fd: number;
	try {
		fd = openSync(lockPath, "r");
	} catch (error) {
		if (fsErrorCode(error) === "ENOENT") return null;
		throw error;
	}

	try {
		const stats = fstatSync(fd);
		const buffer = Buffer.alloc(LOCK_FILE_READ_BYTES);
		const bytesRead = readSync(fd, buffer, 0, LOCK_FILE_READ_BYTES, 0);
		const recorded = buffer.toString("utf8", 0, bytesRead).trim();
		let pid: number | null = null;
		if (RECORDED_PID_REGEX.test(recorded)) {
			const parsed = Number.parseInt(recorded, 10);
			if (parsed > 0 && Number.isSafeInteger(parsed)) pid = parsed;
		}

		return { pid, identity: { dev: stats.dev, ino: stats.ino } };
	} finally {
		closeSync(fd);
	}
}

/** Moves a stale lock to private quarantine; returns false when the path changed under us and the loop must retry. */
function quarantineStaleLock(lockPath: string, pid: number, snapshot: LockSnapshot): boolean {
	const quarantinePath = `${lockPath}.${pid}.${Bun.randomUUIDv7()}.stale`;
	try {
		renameSync(lockPath, quarantinePath);
	} catch (error) {
		if (fsErrorCode(error) === "ENOENT") return false;
		throw error;
	}
	const renamedAt = new Date();
	utimesSync(quarantinePath, renamedAt, renamedAt);
	const quarantined = readLockSnapshot(quarantinePath);
	const tookOverExpectedLock =
		quarantined !== null && quarantined.pid === snapshot.pid && sameIdentity(quarantined.identity, snapshot.identity);
	if (tookOverExpectedLock) {
		unlinkIfExists(quarantinePath);

		return true;
	}
	restoreQuarantinedLock(quarantinePath, lockPath);

	return false;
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
		const createdIdentity = createLockAtomically(lockPath, pid);
		if (createdIdentity) {
			const current = statIdentity(lockPath);
			if (!(current && sameIdentity(current, createdIdentity))) continue;
			sweepStaleLockFiles(lockPath);

			return;
		}

		const snapshot = readLockSnapshot(lockPath);
		if (!snapshot) continue;
		if (snapshot.pid === pid) {
			sweepStaleLockFiles(lockPath);

			return;
		}
		if (snapshot.pid !== null && isProcessAlive(snapshot.pid)) throwLockHeld(lockPath, snapshot.pid);
		quarantineStaleLock(lockPath, pid, snapshot);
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

	if (readLockSnapshot(lockPath)?.pid !== pid) return;

	try {
		unlinkSync(lockPath);
	} catch (error) {
		if (fsErrorCode(error) !== "ENOENT") throw error;
	}
}
