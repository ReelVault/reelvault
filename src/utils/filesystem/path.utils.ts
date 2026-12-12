import { realpath } from "node:fs/promises";
import { basename, extname, join, resolve, sep } from "node:path";
import { serverConfig } from "@/config/server/server.config";
import { revisionMemo } from "@/config/settings-revision.cache";

// The settings store clones array values on every read, so the extension list
// identity never matches. Key the Set off the store revision instead.
const supportedVideoExtensions = revisionMemo(() => new Set(serverConfig.media.supportedVideoExtensions));
const BACKSLASH_REGEX = /\\+/g;
const MULTI_SLASH_REGEX = /\/+/g;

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
	// Most catalog paths are already forward-slashed with single separators; one
	// scan decides, and only a path that needs rewriting pays for the regex passes.
	for (let index = 0; index < path.length; index++) {
		const code = path.charCodeAt(index);
		if (code === 92 /* \ */ || (code === 47 /* / */ && path.charCodeAt(index + 1) === 47)) {
			return path.replaceAll(BACKSLASH_REGEX, "/").replaceAll(MULTI_SLASH_REGEX, "/");
		}
	}

	return path;
}

export function isSubpath(candidatePath: string, parentDir: string): boolean {
	const resolvedCandidate = resolve(candidatePath);
	const resolvedParent = resolve(parentDir);
	// A root parent ("/") must not become "//" — append the separator only
	// when the parent does not already end with one.
	const prefix = resolvedParent.endsWith(sep) ? resolvedParent : `${resolvedParent}${sep}`;

	return resolvedCandidate.startsWith(prefix);
}

/** Resolves `candidate` under `root`; undefined when the result escapes the root. */
export function resolveWithin(root: string, candidate: string): string | undefined {
	const target = resolve(join(root, candidate));

	return isSubpath(target, root) ? target : undefined;
}

export type ConfinedRealPath = { status: "confined"; path: string } | { status: "escaped"; path: string } | { status: "missing" };

/** Checks one path against roots resolved once for a whole batch of checks. */
export type ConfinedRealPathResolver = (filePath: string) => Promise<ConfinedRealPath>;

/**
 * Creates a confinement checker that resolves `roots` once — lazily, on the
 * first candidate that exists — and reuses that resolution for every check:
 * a directory scan checks tens of thousands of files against one root, so
 * re-resolving the root per file doubled its realpath calls. Each candidate
 * still gets a fresh realpath, so a link swapped in mid-scan is judged by its
 * current target; only the roots come from the resolution taken when the
 * checker first runs. Create one checker per scan (the single-shot
 * {@link resolveConfinedRealPath} creates one per call) so the roots are
 * never older than the scan that uses them. A root that cannot be resolved
 * falls back to its lexical path, as before.
 */
export function createConfinedRealPathResolver(roots: readonly string[]): ConfinedRealPathResolver {
	const rootSnapshot = [...roots];
	let realRoots: Promise<readonly string[]> | undefined;
	const resolveRoots = (): Promise<readonly string[]> => {
		realRoots ??= Promise.all(rootSnapshot.map(async (root) => await realpath(root).catch(() => root)));

		return realRoots;
	};

	return async (filePath) => {
		const realFilePath = await realpath(filePath).catch(() => null);
		if (!realFilePath) return { status: "missing" };

		const resolvedRoots = await resolveRoots();
		for (const realRoot of resolvedRoots) {
			if (isSubpath(realFilePath, realRoot)) return { status: "confined", path: realFilePath };
		}

		return { status: "escaped", path: realFilePath };
	};
}

/**
 * Follows symlinks before the final confinement check: a link planted inside an
 * allowed root must not name a file outside it. `missing` covers a vanished or
 * dangling path so callers can keep their existing not-found behavior. The
 * roots are resolved fresh on every call.
 */
export async function resolveConfinedRealPath(filePath: string, roots: readonly string[]): Promise<ConfinedRealPath> {
	return await createConfinedRealPathResolver(roots)(filePath);
}
