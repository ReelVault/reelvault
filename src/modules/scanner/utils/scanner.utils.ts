import { resolve } from "node:path";
import { getFileLinkStats, getFileStats } from "@/utils/filesystem/file.utils";
import { normalizePath } from "@/utils/filesystem/path.utils";

/** Work between event-loop hand-backs during a scan, so a large library walk cannot hold the loop (the retention prune's slice). */
export const SCAN_YIELD_SLICE_MS = 2;

/** Files a scan loop handles between clock checks while time-slicing. */
export const SCAN_YIELD_CHECK_EVERY = 500;

/**
 * A configured pattern list containing this sentinel opts out of the fixed
 * safety rules (hidden segments, temp suffixes and `sample.*` files).
 * Everything else in the list is still applied as a wildcard pattern.
 */
export const SCAN_DEFAULT_RULES_OPT_OUT = "!defaults";

export const MIN_SCAN_DEPTH = 1;
export const MAX_SCAN_DEPTH = 64;
export const DEFAULT_SCAN_DEPTH = 10;

/** A configured depth is bounded before it reaches the filesystem walk. */
export function boundScanMaxDepth(depth: number): number {
	if (!Number.isFinite(depth)) return DEFAULT_SCAN_DEPTH;

	return Math.min(MAX_SCAN_DEPTH, Math.max(MIN_SCAN_DEPTH, Math.trunc(depth)));
}

/** Normalized `root/` prefixes shared by the path filters and the per-root removal baseline. */
export function rootPathPrefixes(roots: readonly string[]): string[] {
	return roots.map((root) => {
		// Normalize to forward slashes: on Windows a resolved root uses `\`, which
		// would never prefix-match a resolved file path in this comparison.
		const resolved = normalizePath(resolve(root));

		return resolved.endsWith("/") ? resolved : `${resolved}/`;
	});
}

/**
 * True when `path` is already the canonical absolute POSIX form `resolve` would
 * return: absolute, no backslashes, no repeated or trailing separator and no
 * `.`/`..` segment. Anything else (relative, Windows, dotted) falls back to
 * `resolve`, so the fast path never changes the answer.
 */
function isCanonicalAbsolutePath(path: string): boolean {
	if (!path.startsWith("/") || path.endsWith("/") || path.includes("\\") || path.includes("//")) return false;
	if (path === "/") return true;
	// A dot segment is the only remaining thing `resolve` rewrites, and most
	// paths have none: the native search avoids walking every path in JS.
	if (!path.includes("/.")) return true;

	let start = 1;
	for (let index = 1; index <= path.length; index++) {
		if (index < path.length && path.charCodeAt(index) !== 47) continue;

		const length = index - start;
		const isDot = length === 1 && path.charCodeAt(start) === 46;
		const isDotDot = length === 2 && path.charCodeAt(start) === 46 && path.charCodeAt(start + 1) === 46;
		if (length === 0 || isDot || isDotDot) return false;
		start = index + 1;
	}

	return true;
}

export function isPathWithinRoots(filePath: string, rootPrefixes: readonly string[]): boolean {
	const resolved = normalizePath(isCanonicalAbsolutePath(filePath) ? filePath : resolve(filePath));

	return rootPrefixes.some((prefix) => resolved.startsWith(prefix));
}

export function filterPathsWithinRoots(filePaths: string[], roots: string[]): string[] {
	if (filePaths.length === 0 || roots.length === 0) return [];

	const prefixes = rootPathPrefixes(roots);

	return filePaths.filter((filePath) => isPathWithinRoots(filePath, prefixes));
}

/**
 * Safety guard for the removal phase: a transient storage failure (unmounted
 * NAS, permission error) makes a scan see an empty or drastically smaller
 * library. Removing records in that state would cascade-delete watched history
 * and markers, so the removal phase must be refused.
 */
export function isMassRemoval(existingRecords: number, removalCandidates: number, filesOnDisk: number): boolean {
	if (existingRecords <= 0 || removalCandidates <= 0) return false;

	if (filesOnDisk <= 0) return true;

	return removalCandidates >= Math.max(5, Math.ceil(existingRecords * 0.5));
}

/**
 * Bounded stat of one changed path; `null` means the path is gone. A symbolic link is reported as a
 * non-file: the full scan never lists a link, so a link a watcher event names must not enter the library
 * either. A link to a file outside the library would otherwise be probed and its tags stored.
 */
export async function statChangedPath(filePath: string): Promise<{ size: number; mtimeMs: number; isFile: boolean } | null> {
	const linkStats = await getFileLinkStats(filePath);
	if (linkStats === null) return null;
	if (!linkStats.isSymbolicLink()) return { size: linkStats.size, mtimeMs: linkStats.mtimeMs, isFile: linkStats.isFile() };

	// A link is reported from its target: a dangling link is gone (`null`), and
	// a link to anything else keeps the target's size/mtime as a non-file.
	const targetStats = await getFileStats(filePath);
	if (targetStats === null) return null;

	return { size: targetStats.size, mtimeMs: targetStats.mtimeMs, isFile: false };
}
