import { realpath } from "node:fs/promises";
import { basename, extname, join, resolve, sep } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { revisionMemo } from "@/config/settings-revision.cache";

// The settings store clones array values on every read, so the extension list
// identity never matches. Key the Set off the store revision instead.
const supportedVideoExtensions = revisionMemo(() => new Set(serverConfig.media.supportedVideoExtensions));
const MULTI_SLASH_REGEX = /\/+/g;
const WINDOWS_SEPARATOR_REGEX = /[\\/]+/g;

export function getFileNameWithoutExt(path: string): string {
	const base = basename(path);
	const ext = extname(base);

	return ext ? base.slice(0, -ext.length) : base;
}

export function getExtension(path: string): string {
	return extname(path).toLowerCase();
}

export function isVideoFile(path: string): boolean {
	return supportedVideoExtensions().has(getExtension(path));
}

export function normalizePath(path: string): string {
	// Most catalog paths are already forward-slashed with single separators; the
	// native searches decide (any backslash on Windows, any repeated slash), and
	// only a path that needs rewriting pays for the regex passes. A backslash is
	// an ordinary character in a POSIX file name, never a separator.
	if (sep === "\\") {
		if (path.includes("\\")) return path.replaceAll(WINDOWS_SEPARATOR_REGEX, "/");
		if (path.includes("//")) return path.replaceAll(MULTI_SLASH_REGEX, "/");

		return path;
	}
	if (path.includes("//")) {
		return path.replaceAll(MULTI_SLASH_REGEX, "/");
	}

	return path;
}

/**
 * True when `path` is already the canonical absolute POSIX form `resolve` would
 * return: absolute, no backslashes, no repeated or trailing separator and no
 * `.`/`..` segment. Anything else (relative, Windows, dotted) falls back to
 * `resolve`, so the fast path never changes the answer.
 */
export function isCanonicalAbsolutePath(path: string): boolean {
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

/**
 * True when every segment of `path` (split on either separator) is already in
 * the form path normalization returns: no empty segment (leading, trailing or
 * repeated separator) and no `.`/`..` segment. Anything else must go through
 * the normalizing `join`/`relative` calls, whose result would differ.
 */
export function isNormalizedRelativePath(path: string): boolean {
	let start = 0;
	for (let index = 0; index <= path.length; index++) {
		if (index < path.length) {
			const code = path.charCodeAt(index);
			if (code !== 47 /* / */ && code !== 92 /* \ */) continue;
		}

		const length = index - start;
		if (length === 0) return false;
		if (length === 1 && path.charCodeAt(start) === 46 /* . */) return false;
		if (length === 2 && path.charCodeAt(start) === 46 /* . */ && path.charCodeAt(start + 1) === 46 /* . */) return false;
		start = index + 1;
	}

	return true;
}

// NTFS and APFS (the defaults on Windows and macOS) compare names
// case-insensitively, so a library root configured with one casing must still
// match a stored file path with another. A case-sensitive volume keeps the
// exact compare: there two names differing only in case are different files.
const PATH_CASE_INSENSITIVE = process.platform === "win32" || process.platform === "darwin";

/**
 * True when `candidate` starts with `prefix`. On case-insensitive platforms the
 * comparison folds case after an exact match failed, so the common path stays
 * allocation-free. Callers that need a segment boundary check it themselves.
 */
export function startsWithPathPrefix(candidate: string, prefix: string, caseInsensitive: boolean = PATH_CASE_INSENSITIVE): boolean {
	if (candidate.startsWith(prefix)) return true;
	if (!caseInsensitive) return false;

	return candidate.slice(0, prefix.length).toLowerCase() === prefix.toLowerCase();
}

export function isSubpath(candidatePath: string, parentDir: string): boolean {
	// Canonical inputs (realpath outputs qualify) need no resolve: a separator
	// boundary right after the parent is exactly the old prefix test. The root
	// itself is accepted alongside the predicate, which excludes it.
	if (
		sep === "/" &&
		(parentDir === "/" || isCanonicalAbsolutePath(parentDir)) &&
		(candidatePath === "/" || isCanonicalAbsolutePath(candidatePath))
	) {
		// Under a root parent the old prefix is "/" itself, so every absolute
		// candidate matches — the root candidate included.
		if (parentDir === "/") return true;

		return (
			candidatePath.length > parentDir.length &&
			candidatePath.charCodeAt(parentDir.length) === 47 /* / */ &&
			startsWithPathPrefix(candidatePath, parentDir)
		);
	}

	const resolvedCandidate = resolve(candidatePath);
	const resolvedParent = resolve(parentDir);
	// A root parent ("/") must not become "//" — append the separator only
	// when the parent does not already end with one.
	const prefix = resolvedParent.endsWith(sep) ? resolvedParent : `${resolvedParent}${sep}`;

	return startsWithPathPrefix(resolvedCandidate, prefix);
}

/**
 * Index of the longest root that equals `target` or is one of its ancestors; the first root wins a length tie.
 * Roots and target are compared as given — callers resolve them first when they need resolved paths.
 */
export function longestMatchingRootIndex(resolvedRoots: readonly string[], target: string): number | undefined {
	let bestIndex: number | undefined;
	let bestLength = -1;
	for (let index = 0; index < resolvedRoots.length; index++) {
		const root = resolvedRoots[index] ?? "";
		if ((target === root || isSubpath(target, root)) && root.length > bestLength) {
			bestIndex = index;
			bestLength = root.length;
		}
	}

	return bestIndex;
}

/** Resolves `candidate` under `root`; undefined when the result escapes the root. */
export function resolveWithin(root: string, candidate: string): string | undefined {
	const target = resolve(join(root, candidate));

	return isSubpath(target, root) ? target : undefined;
}

export type ConfinedRealPath = { status: "confined"; path: string } | { status: "escaped"; path: string } | { status: "missing" };

/** Checks one path against roots resolved once for a whole batch of checks. */
export type ConfinedRealPathResolver = (filePath: string) => Promise<ConfinedRealPath>;

// Single-shot callers (image/subtitle serving, backups) re-resolved the roots
// on every request, doubling their realpath calls. The roots now come from a
// bounded TTL cache keyed by the exact roots tuple, so a settings change — a
// different tuple — applies at once while an unchanged tuple reuses the last
// resolution for up to the TTL. Only roots are cached: every candidate still
// gets a fresh realpath, so a link swapped in inside the window is judged by
// its current target. A root that fails to resolve is never reused: the
// lexical fallback decides that call, and the next call with those roots
// discards the failed resolution and resolves fresh.
const CONFINED_ROOT_CACHE_TTL_MS = 60_000;
const CONFINED_ROOT_CACHE_MAX_ENTRIES = 32;

interface ResolvedRootPaths {
	allResolved: boolean;
	realRoots: readonly string[];
}

interface ConfinedRootCacheEntry {
	expiresAt: number;
	resolution: Promise<ResolvedRootPaths>;
}

const confinedRootCache = new Map<string, ConfinedRootCacheEntry>();

/** Resolves each root once, falling back to its lexical path when it cannot be resolved. */
async function resolveRootPathsChecked(roots: readonly string[]): Promise<ResolvedRootPaths> {
	let allResolved = true;
	const realRoots = await Promise.all(
		roots.map(async (root) => {
			const realRoot = await realpath(root).catch(() => null);
			if (realRoot === null) {
				allResolved = false;
				return root;
			}

			return realRoot;
		}),
	);

	return { allResolved, realRoots };
}

async function resolveRootPaths(roots: readonly string[]): Promise<readonly string[]> {
	const { realRoots } = await resolveRootPathsChecked(roots);

	return realRoots;
}

function evictExpiredConfinedRoots(now: number): void {
	for (const [key, entry] of confinedRootCache) {
		if (entry.expiresAt <= now) confinedRootCache.delete(key);
	}
}

async function resolveConfinedRootsCached(roots: readonly string[]): Promise<readonly string[]> {
	const key = JSON.stringify(roots);
	const now = Date.now();
	const cached = confinedRootCache.get(key);
	if (cached && cached.expiresAt > now) {
		// Reinsert so eviction drops the least recently used roots first.
		confinedRootCache.delete(key);
		confinedRootCache.set(key, cached);

		const resolution = await cached.resolution;
		if (resolution.allResolved) return resolution.realRoots;

		// A failed resolution is never reused: drop it and resolve fresh below.
		if (confinedRootCache.get(key) === cached) confinedRootCache.delete(key);
	} else if (cached) {
		confinedRootCache.delete(key);
	}

	evictExpiredConfinedRoots(now);
	while (confinedRootCache.size >= CONFINED_ROOT_CACHE_MAX_ENTRIES) {
		const oldest = confinedRootCache.keys().next();
		if (oldest.done) break;
		confinedRootCache.delete(oldest.value);
	}

	const entry: ConfinedRootCacheEntry = { expiresAt: now + CONFINED_ROOT_CACHE_TTL_MS, resolution: resolveRootPathsChecked(roots) };
	confinedRootCache.set(key, entry);

	const resolution = await entry.resolution;

	return resolution.realRoots;
}

/**
 * A root prepared once for a batch of confinement checks, so the parent side
 * of {@link isSubpath} (the canonical test, and on the fallback path the
 * resolved prefix) is computed once instead of per file.
 */
interface PreparedConfinedRoot {
	parentDir: string;
	/** The canonical fast path applies: POSIX with a root or canonical parent. */
	fastPath: boolean;
	/** `resolve(parentDir)` plus its separator, computed on first fallback use. */
	resolvedPrefix: string | undefined;
}

function prepareConfinedRoot(parentDir: string): PreparedConfinedRoot {
	return {
		parentDir,
		fastPath: sep === "/" && (parentDir === "/" || isCanonicalAbsolutePath(parentDir)),
		resolvedPrefix: undefined,
	};
}

/** `isSubpath` against a prepared root; `candidateFast` is the candidate's canonical test, computed once per candidate. */
function isSubpathOfPreparedRoot(candidatePath: string, candidateFast: boolean, prepared: PreparedConfinedRoot): boolean {
	if (prepared.fastPath && candidateFast) {
		if (prepared.parentDir === "/") return true;

		return (
			candidatePath.length > prepared.parentDir.length &&
			candidatePath.charCodeAt(prepared.parentDir.length) === 47 /* / */ &&
			startsWithPathPrefix(candidatePath, prepared.parentDir)
		);
	}

	if (prepared.resolvedPrefix === undefined) {
		const resolvedParent = resolve(prepared.parentDir);
		prepared.resolvedPrefix = resolvedParent.endsWith(sep) ? resolvedParent : `${resolvedParent}${sep}`;
	}

	return startsWithPathPrefix(resolve(candidatePath), prepared.resolvedPrefix);
}

/**
 * Creates a confinement checker that resolves `roots` once — lazily, on the
 * first candidate that exists — and reuses that resolution for every check:
 * a directory scan checks tens of thousands of files against one root, so
 * re-resolving the root per file doubled its realpath calls. Each candidate
 * still gets a fresh realpath, so a link swapped in mid-scan is judged by its
 * current target; only the roots come from the resolution taken when the
 * checker first runs. Create one checker per scan so the roots are never
 * older than the scan that uses them (the single-shot
 * {@link resolveConfinedRealPath} instead reuses roots from a short-lived TTL
 * cache). A root that cannot be resolved falls back to its lexical path, as
 * before.
 */
export function createConfinedRealPathResolver(roots: readonly string[]): ConfinedRealPathResolver {
	const rootSnapshot = [...roots];
	let realRoots: Promise<readonly string[]> | undefined;
	let preparedRoots: PreparedConfinedRoot[] | undefined;
	const resolveRoots = (): Promise<readonly string[]> => {
		realRoots ??= resolveRootPaths(rootSnapshot);

		return realRoots;
	};

	return async (filePath) => {
		const realFilePath = await realpath(filePath).catch(() => null);
		if (!realFilePath) return { status: "missing" };

		const resolvedRoots = await resolveRoots();
		// Roots resolve once per checker, so their prepared form does too.
		preparedRoots ??= resolvedRoots.map((root) => prepareConfinedRoot(root));
		const candidateFast = sep === "/" && (realFilePath === "/" || isCanonicalAbsolutePath(realFilePath));
		for (const preparedRoot of preparedRoots) {
			if (isSubpathOfPreparedRoot(realFilePath, candidateFast, preparedRoot)) return { status: "confined", path: realFilePath };
		}

		return { status: "escaped", path: realFilePath };
	};
}

/**
 * Follows symlinks before the final confinement check: a link planted inside an
 * allowed root must not name a file outside it. `missing` covers a vanished or
 * dangling path so callers can keep their existing not-found behavior.
 *
 * Roots come from the bounded TTL cache above, keyed by the exact roots
 * tuple: within the window a repointed root keeps deciding by its previous
 * target, so a file under the new target reads as `escaped` rather than
 * confined and only targets the roots previously resolved to can still read
 * as confined — staleness never admits a path outside every target the roots
 * resolved to in the window. Pass `{ freshRoots: true }` to resolve the roots
 * on this call and neither read nor write the cache (write/delete callers
 * that must judge against the roots as they are now).
 */
export async function resolveConfinedRealPath(
	filePath: string,
	roots: readonly string[],
	options?: { freshRoots?: boolean },
): Promise<ConfinedRealPath> {
	const realFilePath = await realpath(filePath).catch(() => null);
	if (!realFilePath) return { status: "missing" };

	let resolvedRoots: readonly string[];
	if (options?.freshRoots) {
		resolvedRoots = await resolveRootPaths(roots);
	} else {
		resolvedRoots = await resolveConfinedRootsCached(roots);
	}
	for (const realRoot of resolvedRoots) {
		if (isSubpath(realFilePath, realRoot)) return { status: "confined", path: realFilePath };
	}

	return { status: "escaped", path: realFilePath };
}
