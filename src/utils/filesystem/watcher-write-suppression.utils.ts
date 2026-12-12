import { resolve } from "node:path";

/** A core sidecar write emits an fs event; suppress it long enough for the watcher to see it. */
const SUPPRESS_TTL_MS = 10_000;
/** Bound the map even under a pathological metadata refresh; expired entries are pruned on write. */
const MAX_SUPPRESSED_PATHS = 10_000;

const suppressedUntil = new Map<string, number>();
let writesSincePrune = 0;

function pruneExpired(now: number): void {
	for (const [path, until] of suppressedUntil) {
		if (until <= now) suppressedUntil.delete(path);
	}
}

/** Expiry alone cannot bound a burst inside one TTL, so fall back to dropping the oldest writes. */
function evictOldestIfFull(): void {
	while (suppressedUntil.size >= MAX_SUPPRESSED_PATHS) {
		const oldest = suppressedUntil.keys().next().value;
		if (oldest === undefined) return;

		suppressedUntil.delete(oldest);
	}
}

/** Marks a path this process is about to write, so its own watcher event does not trigger a scan. */
export function suppressWatcherPath(path: string, ttlMs = SUPPRESS_TTL_MS): void {
	const now = Date.now();
	writesSincePrune++;
	if (writesSincePrune >= 256) {
		writesSincePrune = 0;
		pruneExpired(now);
	}

	// The bound is enforced on every write: a full prune per write would rescan
	// the whole map once it is full, which is quadratic in a burst.
	evictOldestIfFull();

	suppressedUntil.set(resolve(path), now + ttlMs);
}

function isSuppressedKey(key: string): boolean {
	const until = suppressedUntil.get(key);
	if (until === undefined) return false;
	if (until <= Date.now()) {
		suppressedUntil.delete(key);

		return false;
	}

	return true;
}

/** True while the path was written by core and its fs event should be ignored. */
export function isWatcherPathSuppressed(path: string): boolean {
	return isSuppressedKey(resolve(path));
}

/** Suppression lookup for a key that is already resolved, as the map keys are. */
export function isWatcherPathSuppressedResolved(resolvedPath: string): boolean {
	return isSuppressedKey(resolvedPath);
}
