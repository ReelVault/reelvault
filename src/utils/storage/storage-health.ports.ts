import { basename } from "node:path";
import { FS_STAT_TIMEOUT_MS, MINUTE } from "@/config/server/server.constants";
import { PromiseTimeoutError, withTimeout } from "@/utils/async/promise.utils";
import { DomainError, isMissingFile } from "@/utils/errors/domain.errors";

/** Failures a bounded file or directory operation can record against its storage. */
export type StorageFailureReason =
	| "frame_timeout"
	| "frame_error"
	| "grid_timeout"
	| "grid_error"
	| "empty_sprite"
	| "read_timeout"
	| "io_error";

/**
 * The circuit breaker the leaf layers consult. `system/storage-health.service`
 * registers its singleton at boot; without a registration the bounded helpers
 * keep their old behavior (one bounded call, no shared failure memory).
 */
export interface StorageHealthPort {
	getRootForPath(path: string): string;
	isRootDegraded(path: string): boolean;
	/** Degradation check for a root `getRootForPath` already returned; ports without it resolve the path again. */
	isRootDegradedForRoot?(root: string): boolean;
	recordFailure(path: string, reason: StorageFailureReason): void;
	recordSuccess(path: string): void;
	/** Test seam for the recovery probe interval. */
	now?: (() => number) | undefined;
}

let registered: StorageHealthPort | undefined;

/** One recovery stat per root per interval; a bounded set so the map cannot grow without limit. */
const RECOVERY_PROBE_INTERVAL_MS = MINUTE;
const MAX_PROBE_ROOTS = 64;
const nextProbeAt = new Map<string, number>();
const probingRoots = new Set<string>();

/** Registers the storage-health circuit breaker, or restores the unregistered default with `undefined`. */
export function registerStorageHealthPort(port: StorageHealthPort | undefined): void {
	registered = port;
	nextProbeAt.clear();
	probingRoots.clear();
}

export function getStorageHealthPort(): StorageHealthPort | undefined {
	return registered;
}

/** Reserves the single allowed probe for a root, or refuses when one is already due or in flight. */
function reserveProbe(root: string, now: number): boolean {
	if (probingRoots.has(root)) return false;

	const allowedAt = nextProbeAt.get(root);
	if (allowedAt !== undefined && now < allowedAt) return false;

	nextProbeAt.delete(root);
	nextProbeAt.set(root, now + RECOVERY_PROBE_INTERVAL_MS);
	if (nextProbeAt.size > MAX_PROBE_ROOTS) {
		const oldest = nextProbeAt.keys().next().value;
		if (oldest !== undefined) nextProbeAt.delete(oldest);
	}
	probingRoots.add(root);

	return true;
}

/** Error params carry the leaf of a path, never a home directory or a full media path. */
function safePathComponent(path: string): string {
	return basename(path) || path;
}

export function storageUnavailableError(path: string, cause?: unknown): DomainError {
	const root = registered?.getRootForPath(path) ?? path;

	return new DomainError("internal", `Storage unavailable: ${path}`, {
		...(cause === undefined ? {} : { cause }),
		code: "storage.unavailable",
		params: { root: safePathComponent(root) },
	});
}

interface GuardedOperationOptions {
	timeoutMs?: number | undefined;
	label?: string | undefined;
}

/**
 * Runs one bounded filesystem operation with the circuit breaker in front of it.
 * A degraded root fails fast with `storage.unavailable` except for one bounded
 * probe per interval; a successful probe clears the degradation, so recovery
 * needs no restart. Timeouts and real I/O errors are recorded against the path.
 */
export async function withStorageHealth<T>(
	path: string,
	run: (target: string) => Promise<T>,
	options: GuardedOperationOptions = {},
): Promise<T> {
	const health = registered;
	const timeoutMs = options.timeoutMs ?? FS_STAT_TIMEOUT_MS;
	const label = options.label ?? `storage ${path}`;
	if (!health) return await withTimeout(run(path), timeoutMs, label);

	const root = health.getRootForPath(path);
	let degraded: boolean;
	if (health.isRootDegradedForRoot) degraded = health.isRootDegradedForRoot(root);
	else degraded = health.isRootDegraded(path);
	if (degraded) {
		await probeRecovery(path, root, run, health, timeoutMs);
	} else {
		nextProbeAt.delete(root);
	}

	try {
		return await withTimeout(run(path), timeoutMs, label);
	} catch (error) {
		if (error instanceof PromiseTimeoutError) health.recordFailure(path, "read_timeout");
		else if (!isMissingFile(error)) health.recordFailure(path, "io_error");
		throw error;
	}
}

async function probeRecovery<T>(
	path: string,
	root: string,
	run: (target: string) => Promise<T>,
	health: StorageHealthPort,
	timeoutMs: number,
): Promise<void> {
	const now = health.now?.() ?? Date.now();
	if (!reserveProbe(root, now)) throw storageUnavailableError(path);

	try {
		// Stat the mount itself: one bounded call proves whether storage answers.
		await withTimeout(run(root), timeoutMs, `storage recovery ${root}`);
		health.recordSuccess(root);
		nextProbeAt.delete(root);
	} catch (error) {
		health.recordFailure(root, error instanceof PromiseTimeoutError ? "read_timeout" : "io_error");
		throw storageUnavailableError(path, error);
	} finally {
		probingRoots.delete(root);
	}
}
