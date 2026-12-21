import { join, resolve, sep } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { isIgnoredRelativePath } from "@/modules/scanner/disk/file.scanner";
import { serverRescueService } from "@/system/server-rescue.service";
import { isCanonicalAbsolutePath } from "@/utils/filesystem/path.utils";
import { isWatcherPathSuppressedResolved } from "@/utils/filesystem/watcher-write-suppression.utils";

import type { LibraryWatcherState, PendingScanState } from "./state.types";
import { armTimer, RESCUE_RECHECK_MS, WATCHER_SCAN_MAX_ATTEMPTS, watcherScanRetryDelayMs } from "./timing.utils";

/** The library path a filesystem event belongs to. */
interface WatchedTarget {
	libraryId: string;
	pathId: string;
	rootPath: string;
}

/** A burst larger than this is cheaper to resolve with one full path scan. */
export const MAX_WATCHER_CHANGED_PATHS = 256;

/**
 * The resolved path of `filename` under a root the watcher already resolved at start.
 * A joined candidate that is already canonical keeps its concatenated form; anything
 * non-canonical (repeated separators, dot segments, backslashes, a relative root)
 * falls back to `resolve(join(...))`, so the result is identical either way.
 */
function canonicalChangedPath(rootPath: string, filename: string): string {
	const joined = rootPath.endsWith(sep) ? `${rootPath}${filename}` : `${rootPath}${sep}${filename}`;
	if (!joined.includes("\0") && isCanonicalAbsolutePath(joined)) return joined;

	return resolve(join(rootPath, filename));
}

/**
 * Entry point for fs events. A burst of changes re-arms one debounce timer per
 * path; the scan fires once the disk has been quiet for the configured delay.
 */
export function handleFsEvent(state: LibraryWatcherState, target: WatchedTarget, eventType: string, filename: string | null): void {
	if (state.isShuttingDown || !serverConfig.scanning.autoWatcherEnabled) return;

	// Filter out temporary and hidden files, and writes this process just made
	// (sidecar NFOs/artwork use atomic rename, which emits an event for the target).
	// The canonical changed path is computed once and reused for the suppression
	// check and the pending scan below.
	let changedPath: string | undefined;
	if (filename !== null) {
		if (filename && isIgnoredRelativePath(filename)) return;

		changedPath = canonicalChangedPath(target.rootPath, filename);
		if (filename && isWatcherPathSuppressedResolved(changedPath)) return;
	}

	state.logger.debug("Filesystem change detected in library path", {
		libraryId: target.libraryId,
		pathId: target.pathId,
		eventType,
		filename: filename ?? "(unknown)",
	});
	const scanKey = `${target.libraryId}:${target.pathId}`;
	const existing = state.pendingScans.get(scanKey);
	if (existing) {
		state.clock.clearTimeout(existing.timer);
	}

	// Re-arm the quiet window, but never let a continuous writer defer the scan
	// forever. The first event of the burst starts a hard ceiling; once it is
	// reached, the next tick fires even if events keep arriving.
	const now = state.clock.now();
	const quietMs = Math.max(2, serverConfig.scanning.autoWatcherDelaySeconds) * 1000;
	const maxDeferralMs = quietMs * 2;
	const firstEventAt = existing?.firstEventAt ?? now;
	const delayMs = Math.min(quietMs, Math.max(0, firstEventAt + maxDeferralMs - now));

	const pending = existing ?? { timer: undefined, firstEventAt: now, changedPaths: new Set<string>(), ambiguous: false, attempts: 0 };
	if (changedPath === undefined) {
		// No concrete file: a directory-level event or a rename whose old path is
		// unknown. Only a walk of the library path can resolve it.
		pending.ambiguous = true;
	} else if (!pending.ambiguous) {
		if (pending.changedPaths.size >= MAX_WATCHER_CHANGED_PATHS) pending.ambiguous = true;
		else pending.changedPaths.add(changedPath);
	}
	pending.timer = armScanTimer(state, scanKey, target, delayMs);
	state.pendingScans.set(scanKey, pending);
}

function armScanTimer(state: LibraryWatcherState, scanKey: string, target: WatchedTarget, delayMs: number): unknown {
	return armTimer(state.clock, () => fireScan(state, scanKey, target), delayMs);
}

/** Holds a pending scan for another `delayMs`, replacing its timer. */
function rearmScan(state: LibraryWatcherState, scanKey: string, target: WatchedTarget, pending: { timer: unknown }, delayMs: number): void {
	state.clock.clearTimeout(pending.timer);
	pending.timer = armScanTimer(state, scanKey, target, delayMs);
}

async function fireScan(state: LibraryWatcherState, scanKey: string, target: WatchedTarget): Promise<void> {
	const pending = state.pendingScans.get(scanKey);
	if (!pending) return;

	const { libraryId, pathId, rootPath } = target;
	const changedPaths = pending.ambiguous || pending.changedPaths.size === 0 ? undefined : [...pending.changedPaths];

	if (state.isShuttingDown || !serverConfig.scanning.autoWatcherEnabled) {
		state.clock.clearTimeout(pending.timer);
		state.pendingScans.delete(scanKey);

		return;
	}

	const delaySeconds = serverConfig.scanning.autoWatcherDelaySeconds;

	// Server rescue active: background work is paused, so hold the scan (the pending
	// entry stays alive) and re-check until the system recovers.
	if (serverRescueService.isThrottling()) {
		rearmScan(state, scanKey, target, pending, RESCUE_RECHECK_MS);
		state.logger.debug("Filesystem changes held: server rescue is active, scan postponed", { libraryId, pathId });

		return;
	}

	// Cooldown: minimum gap between two watcher-triggered scans of the same path.
	// During bulk copies the debounce fires after every quiet gap; the cooldown
	// collapses those into one scan per window. The pending entry stays alive so
	// the final catch-up scan still runs when the cooldown expires.
	const cooldownUntil = state.cooldowns.get(scanKey) ?? 0;
	const remainingMs = cooldownUntil - state.clock.now();
	if (remainingMs > 0) {
		rearmScan(state, scanKey, target, pending, remainingMs);
		state.logger.debug("Filesystem changes held: scan cooldown active", {
			libraryId,
			pathId,
			remainingMs,
		});

		return;
	}

	state.pendingScans.delete(scanKey);
	const cooldownSeconds = serverConfig.scanning.autoWatcherCooldownSeconds;

	state.logger.info("Filesystem changes settled, triggering automatic library scan", {
		libraryId,
		pathId,
		rootPath,
		delaySeconds,
		cooldownSeconds,
	});

	try {
		await state.scanPathFn?.(libraryId, pathId, changedPaths);
	} catch (error) {
		state.logger.error("Failed to automatically scan library path after changes settled", error, {
			libraryId,
			pathId,
			rootPath,
		});
		restoreFailedScan(state, scanKey, target, pending);

		return;
	}

	// The cooldown starts only after the scan was actually enqueued: a failed
	// enqueue must neither suppress the retry nor lose the changed paths.
	if (cooldownSeconds > 0) {
		state.cooldowns.set(scanKey, state.clock.now() + cooldownSeconds * 1000);
	} else {
		state.cooldowns.delete(scanKey);
	}
}

/**
 * Puts a burst whose scan enqueue failed back into `pendingScans` with a
 * backoff retry, so one transient failure does not strand changed paths until
 * the periodic rescan. After `WATCHER_SCAN_MAX_ATTEMPTS` consecutive failures
 * the burst is dropped and the periodic rescan owns recovery.
 */
function restoreFailedScan(state: LibraryWatcherState, scanKey: string, target: WatchedTarget, fired: PendingScanState): void {
	if (state.isShuttingDown) return;

	const attempts = fired.attempts + 1;
	if (attempts >= WATCHER_SCAN_MAX_ATTEMPTS) {
		state.logger.error("Watcher scan retry exhausted; changed paths wait for the periodic rescan", {
			libraryId: target.libraryId,
			pathId: target.pathId,
			rootPath: target.rootPath,
			attempts,
		});

		return;
	}

	const retryDelayMs = watcherScanRetryDelayMs(attempts);
	const existing = state.pendingScans.get(scanKey);
	if (existing) {
		// Events arrived while the failed enqueue was in flight; merge the fired
		// burst into theirs instead of overwriting it.
		if (fired.ambiguous || existing.changedPaths.size + fired.changedPaths.size >= MAX_WATCHER_CHANGED_PATHS) {
			existing.ambiguous = true;
		} else {
			for (const changedPath of fired.changedPaths) existing.changedPaths.add(changedPath);
		}
		existing.attempts = attempts;
		rearmScan(state, scanKey, target, existing, retryDelayMs);

		return;
	}

	fired.attempts = attempts;
	// A fresh quiet window: keeping the old firstEventAt would let the next event fire instantly.
	fired.firstEventAt = state.clock.now();
	fired.timer = armScanTimer(state, scanKey, target, retryDelayMs);
	state.pendingScans.set(scanKey, fired);
}
