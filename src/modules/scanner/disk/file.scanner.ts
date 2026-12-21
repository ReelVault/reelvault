import { basename, relative, resolve, sep } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { systemResourcesService } from "@/config/system-resources.service";
import {
	boundScanMaxDepth,
	SCAN_DEFAULT_RULES_OPT_OUT,
	SCAN_YIELD_CHECK_EVERY,
	SCAN_YIELD_SLICE_MS,
} from "@/modules/scanner/utils/scanner.utils";
import type { LibraryPathPolicies } from "@/repositories/libraries/reads.reader";
import { loadPathPolicyEntries, scanIgnorePatternsForPath, scanMaxDepthForPath } from "@/services/policies/library-policy.service";
import { timeoutSignal } from "@/utils/async/cancellation.utils";
import { createLoopYielder } from "@/utils/async/event-loop.utils";
import { mapConcurrent, PromiseTimeoutError, raceWithAbort, withTimeout } from "@/utils/async/promise.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { scanFilesDetailed, scanFilesWithStatsDetailed, type ScannedFileEntry } from "@/utils/filesystem/directory.utils";
import { isCanonicalAbsolutePath, isNormalizedRelativePath } from "@/utils/filesystem/path.utils";
import { createLogger } from "@/utils/logging/logger.utils";

interface ScanOptions {
	paths: string[];
	extensions?: readonly string[] | undefined;
	maxDepth?: number | undefined;
	signal?: AbortSignal | undefined;
}

/**
 * One root's scan outcome as `scanRoots` consumes it: the entries that were
 * found, and whether the root's listing is incomplete (walk/stat failure).
 */
interface RootScan<T> {
	entries: T[];
	incomplete: boolean;
}

/** Stats scan result: entries by resolved path, plus the roots whose listing is incomplete. */
export interface ScanWithStatsResult {
	entries: Map<string, ScannedFileEntry>;
	incompleteRoots: string[];
}

/** Applies the defaults shared by `scan` and `scanWithStats`. */
function resolveScanOptions(options: ScanOptions): {
	paths: string[];
	extensions: readonly string[];
	maxDepth: number | undefined;
	signal: AbortSignal | undefined;
} {
	return {
		paths: options.paths,
		extensions: options.extensions ?? serverConfig.media.supportedVideoExtensions,
		// An explicit depth (a caller's narrow scan) wins over the path policy.
		maxDepth: options.maxDepth === undefined ? undefined : boundScanMaxDepth(options.maxDepth),
		signal: options.signal,
	};
}

/**
 * Bounds live scan globs to the scanner concurrency even after a per-path
 * timeout: a root whose deadline fires returns as incomplete, but its glob
 * keeps counting — and keeps its slot — until the filesystem call actually
 * settles, so later roots wait for a free slot instead of piling more globs
 * onto a dead mount. The wait ends on the caller's signal.
 */
/** One abandoned glob: where it ran, when it started, and when it actually settles. */
interface AbandonedScan {
	path: string;
	startedAt: number;
	settled: Promise<void>;
}

function createAbandonedScanGate(
	concurrency: number,
	signal: AbortSignal | undefined,
	onBlocked?: (abandoned: Array<{ path: string; startedAt: number }>) => void,
) {
	const abandoned = new Set<AbandonedScan>();
	let liveGlobs = 0;

	return {
		async waitForSlot(): Promise<void> {
			let notified = false;
			// The condition is re-read after every settle: liveGlobs changes in
			// the abandoned scans' continuations, never in this loop body.
			for (;;) {
				if (liveGlobs < concurrency) return;

				const pending = [...abandoned].map((scan) => scan.settled);
				// Live globs at the cap with nothing abandoned cannot happen: the
				// waiting root itself holds a mapConcurrent slot without a glob,
				// so the cap can only be reached through abandoned scans.
				if (pending.length === 0) return;

				if (!notified) {
					notified = true;
					onBlocked?.([...abandoned].map((scan) => ({ path: scan.path, startedAt: scan.startedAt })));
				}

				await raceWithAbort(Promise.race(pending), signal);
			}
		},
		globStarted(): void {
			liveGlobs++;
		},
		globSettled(): void {
			liveGlobs--;
		},
		/** Hands a timed-out glob's slot to its settle continuation; returns how many scans are abandoned. */
		abandon(path: string, scanPromise: Promise<unknown>): number {
			const entry: AbandonedScan = { path, startedAt: Date.now(), settled: Promise.resolve() };
			const settleAbandoned = (): void => {
				liveGlobs--;
				abandoned.delete(entry);
			};
			entry.settled = (async () => {
				try {
					await scanPromise;
				} catch {
					// A rejected scan frees its slot exactly like a resolved one.
				} finally {
					settleAbandoned();
				}
			})();
			abandoned.add(entry);

			return abandoned.size;
		},
	};
}

export class FileScannerService {
	readonly serviceName = "FileScannerService";
	readonly logger = createLogger("FileScannerService");

	/** An explicit timeout (tests) wins; otherwise the live `scanning.pathScanTimeoutMs` setting applies. */
	private readonly pathScanTimeoutOverride: number | undefined;

	constructor(pathScanTimeoutOverride?: number) {
		this.pathScanTimeoutOverride = pathScanTimeoutOverride;
	}

	/**
	 * A path whose glob walk exceeds this is skipped for the current run: a dead NFS/CIFS mount can
	 * hang `readdir` indefinitely, which would hold the scan task for the full worker timeout.
	 */
	private get pathScanTimeoutMs(): number {
		return this.pathScanTimeoutOverride ?? serverConfig.scanning.pathScanTimeoutMs;
	}

	async scan(options: ScanOptions): Promise<string[]> {
		const { unique } = await this.scanResolved(
			options,
			(path, extensions, maxDepth, signal) => scanFilesDetailed(path, extensions, maxDepth, signal),
			(filePath) => filePath,
			(_entry, resolvedPath) => resolvedPath,
		);

		return [...unique.values()];
	}

	async scanWithStats(options: ScanOptions): Promise<ScannedFileEntry[]> {
		const { entries } = await this.scanWithStatsDetailed(options);

		return [...entries.values()];
	}

	/**
	 * Stats keyed by resolved path, with the roots whose listing is incomplete.
	 * The library diff needs the map's membership and stats, not a second array
	 * of entries plus a `Map` built from it — that was three copies of every
	 * path on a large library.
	 */
	async scanWithStatsDetailed(options: ScanOptions): Promise<ScanWithStatsResult> {
		const { unique, incompleteRoots } = await this.scanResolved(
			options,
			(path, extensions, maxDepth, signal) => scanFilesWithStatsDetailed(path, extensions, maxDepth, signal),
			(entry) => entry.filePath,
			// The resolved path is usually the globbed one; only copy when it differs.
			(entry, filePath) => (entry.filePath === filePath ? entry : { ...entry, filePath }),
		);

		return { entries: unique, incompleteRoots };
	}

	/**
	 * Shared scan → ignore-filter → resolve/dedupe pass for both scan shapes.
	 *
	 * Each root is deduped as it completes and its result array freed, instead
	 * of retaining every root's array until all roots finish. The map is
	 * therefore ordered by root completion (within-root order is kept); the
	 * admitted set is unchanged — a duplicate resolved path keeps the first
	 * completed root's entry, which stats the same file the other roots saw.
	 */
	private async scanResolved<T>(
		options: ScanOptions,
		scanRoot: (path: string, extensions: readonly string[], maxDepth: number, signal: AbortSignal | undefined) => Promise<RootScan<T>>,
		pathOf: (entry: T) => string,
		withResolvedPath: (entry: T, filePath: string) => T,
	): Promise<{ unique: Map<string, T>; incompleteRoots: string[] }> {
		const unique = new Map<string, T>();
		const yieldLoop = createLoopYielder(SCAN_YIELD_SLICE_MS, { checkEvery: SCAN_YIELD_CHECK_EVERY, primitive: "turn" });

		const incompleteRoots = await this.scanRoots(options, scanRoot, pathOf, async (entries) => {
			for (const entry of entries) {
				const filePath = pathOf(entry);
				// Globbed paths are usually already in the form `resolve` returns.
				const resolvedPath = sep === "/" && isCanonicalAbsolutePath(filePath) ? filePath : resolve(filePath);
				if (!unique.has(resolvedPath)) unique.set(resolvedPath, withResolvedPath(entry, resolvedPath));
				const handedBack = yieldLoop();
				if (handedBack) await handedBack;
			}
		});

		return { unique, incompleteRoots };
	}

	/** Hands each root's filtered entries to `consume` as the root completes; returns the roots whose listing is incomplete. */
	private async scanRoots<T>(
		options: ScanOptions,
		scanRoot: (path: string, extensions: readonly string[], maxDepth: number, signal: AbortSignal | undefined) => Promise<RootScan<T>>,
		pathOf: (entry: T) => string,
		consume: (entries: T[]) => Promise<void>,
	): Promise<string[]> {
		const { paths, extensions, maxDepth, signal } = resolveScanOptions(options);

		// One entries load per scan: every root picks its depth and ignore
		// patterns from the same snapshot, instead of two policy loads per
		// root. A policy change mid-scan applies from the next scan.
		const policyEntries: LibraryPathPolicies[] = [];
		if (paths.length > 0) policyEntries.push(...(await loadPathPolicyEntries()));

		const incompleteRoots: string[] = [];
		const concurrency = systemResourcesService.getScannerConcurrency();
		const gate = createAbandonedScanGate(concurrency, signal, (abandoned) => {
			this.logger.warn("Library path scan is waiting for abandoned scans to settle before starting another glob", { abandoned });
		});

		await mapConcurrent(
			paths,
			concurrency,
			async (path) => {
				// Policies are path-scoped: the longest matching library path wins.
				const patterns = scanIgnorePatternsForPath(policyEntries, path);
				const policyDepth = scanMaxDepthForPath(policyEntries, path);
				const effectiveDepth = maxDepth ?? boundScanMaxDepth(policyDepth);
				// A timed-out glob that is still running keeps its slot (see the
				// gate), so a new glob starts only below the concurrency cap.
				await gate.waitForSlot();
				// The timeout signal stops the real glob; the race below guarantees this
				// root moves on even if the filesystem call ignores the abort.
				const scanSignal = timeoutSignal(this.pathScanTimeoutMs, signal);
				const rootPrefix = scanRootRelativePrefix(path);
				const scanPromise = scanRoot(path, extensions, effectiveDepth, scanSignal);
				gate.globStarted();

				let globSettled = false;
				try {
					const scanned = await withTimeout(scanPromise, this.pathScanTimeoutMs, `Library path scan ${path}`);
					gate.globSettled();
					globSettled = true;
					if (scanned.incomplete) incompleteRoots.push(path);
					await consume(scanned.entries.filter((entry) => !isIgnoredPath(pathOf(entry), path, rootPrefix, patterns)));
				} catch (error) {
					// The caller's abort must propagate; a per-path timeout only skips
					// this path (the scan itself is expected to wind down via scanSignal).
					if (error instanceof PromiseTimeoutError && !signal?.aborted) {
						incompleteRoots.push(path);
						// A timeout thrown by `consume` is not a glob timeout: the glob
						// already settled and released its slot above, so abandoning it
						// would release the same slot a second time when the settled
						// scan promise resolves in the abandon continuation.
						if (globSettled) return;

						const abandonedScans = gate.abandon(path, scanPromise);
						this.logger.error("Library path scan timed out — skipping the path for this run", {
							path,
							timeoutMs: this.pathScanTimeoutMs,
							abandonedScans,
						});

						return;
					}

					if (!globSettled) gate.globSettled();
					throw error;
				}
			},
			signal,
		);

		if (incompleteRoots.length > 0) {
			this.logger.warn("Library path scan incomplete for some roots — their listings must not be treated as complete", { incompleteRoots });
		}

		return incompleteRoots;
	}
}

/**
 * Wildcard ignore patterns (`*`, `?`) matched against the file name and the
 * scan-relative path — patterns without a separator target names anywhere in
 * the tree, patterns with one anchor to the scan root.
 */
const TRAILING_SLASHES_REGEX = /\/+$/;

interface CompiledIgnorePattern {
	regex: RegExp;
	/** Separator-bearing patterns anchor to the scan-relative path, others to a name. */
	pathScoped: boolean;
}

// Patterns are settings-backed and stable across a scan; compile each raw
// pattern once instead of once per file per pattern.
const MAX_COMPILED_IGNORE_PATTERNS = 64;
const compiledIgnorePatterns = new MemoryCache<CompiledIgnorePattern | null>({
	ttlMs: -1,
	maxSize: MAX_COMPILED_IGNORE_PATTERNS,
	name: "scan.compiled-ignore-patterns",
});

function compileIgnorePattern(pattern: string): CompiledIgnorePattern | null {
	// The cache holds `null` for a pattern that compiles to nothing, so the
	// presence check and the read are two steps.
	if (compiledIgnorePatterns.has(pattern)) return compiledIgnorePatterns.get(pattern);

	const trimmed = pattern.trim().toLowerCase();
	let compiled: CompiledIgnorePattern | null = null;
	if (trimmed) {
		const escaped = trimmed
			.replaceAll(/[\\+(){}[\]$^|.]/g, String.raw`\$&`)
			.replaceAll("*", "\u0000")
			.replaceAll("?", "\u0001")
			.replaceAll("\u0000", ".*")
			.replaceAll("\u0001", ".");
		compiled = { regex: new RegExp(`^${escaped}$`), pathScoped: escaped.includes("/") };
	}

	compiledIgnorePatterns.set(pattern, compiled);

	return compiled;
}

/**
 * Roots repeat across every file of a scan; normalizing the same root per file
 * is wasted string work. Bounded because roots come from config (a handful).
 */
const MAX_NORMALIZED_ROOTS = 32;
const normalizedRootCache = new MemoryCache<string>({
	ttlMs: -1,
	maxSize: MAX_NORMALIZED_ROOTS,
	name: "scan.normalized-roots",
});

function normalizeIgnoreRoot(rootPath: string): string {
	const cached = normalizedRootCache.get(rootPath);
	if (cached !== null) return cached;

	const normalized = rootPath.replaceAll("\\", "/").replace(TRAILING_SLASHES_REGEX, "").toLowerCase();
	normalizedRootCache.set(rootPath, normalized);

	return normalized;
}

export function matchesIgnorePattern(filePath: string, rootPath: string, patterns: readonly string[]): boolean {
	if (patterns.length === 0) return false;

	const normalized = filePath.replaceAll("\\", "/").toLowerCase();
	const root = normalizeIgnoreRoot(rootPath);
	const scanRelative = normalized.startsWith(`${root}/`) ? normalized.slice(root.length + 1) : normalized;
	let segments: string[] | undefined;

	return patterns.some((pattern) => {
		const compiled = compileIgnorePattern(pattern);
		if (!compiled) return false;

		// Name-only patterns match any path segment, so ignoring a folder name
		// skips everything inside it; separator-bearing patterns match the
		// scan-relative path.
		if (compiled.pathScoped) return compiled.regex.test(scanRelative);

		segments ??= scanRelative.split("/");

		return segments.some((segment) => compiled.regex.test(segment));
	});
}

/**
 * Scene-release extras bundled next to the real titles ("sample.mkv" demos the
 * encode). Left in, one attaches to the movie as a bogus second version — the
 * scanner skips the name everywhere, like the dot-file rule.
 */
const EXTRA_FILE_NAME_PATTERN = /^sample\.[a-z0-9]+$/i;

/** Editor backup / partial-download suffixes that never hold a complete video. */
const TEMPORARY_FILE_SUFFIXES = ["~", ".tmp", ".part", ".crdownload"] as const;

/**
 * Fixed (non-configurable) scanner ignore rules: traversal markers, real
 * hidden (single-leading-dot) segments and editor/partial-download suffixes.
 * Names starting with two dots (`..foo`) are ordinary names, not hidden.
 * Must be given a path relative to the scan root (or a bare file name) — an
 * absolute path would classify a library that lives under a hidden directory
 * as entirely ignored.
 */
export function isIgnoredRelativePath(filePath: string): boolean {
	let start = 0;
	for (let index = 0; index <= filePath.length; index++) {
		if (index < filePath.length) {
			const code = filePath.charCodeAt(index);
			if (code !== 47 /* / */ && code !== 92 /* \ */) continue;
		}

		const length = index - start;
		if (filePath.charCodeAt(start) === 46 /* . */ && filePath.charCodeAt(start + 1) !== 46 /* . */) return true;
		if (length === 2 && filePath.charCodeAt(start) === 46 /* . */ && filePath.charCodeAt(start + 1) === 46 /* . */) return true;

		// The suffixes contain no separator, so testing at the segment end
		// cannot match across a segment boundary.
		for (const suffix of TEMPORARY_FILE_SUFFIXES) {
			if (filePath.endsWith(suffix, index)) return true;
		}
		start = index + 1;
	}

	return false;
}

/**
 * The `sample.*` test without slicing a basename for every file: the slice is
 * taken only when the name could match — at least eight characters, a first
 * letter that folds to `s` and the pattern's dot in seventh place — and the
 * regex then decides exactly as before.
 */
function matchesSampleFileName(filePath: string): boolean {
	if (sep !== "/") return EXTRA_FILE_NAME_PATTERN.test(basename(filePath));

	let end = filePath.length;
	while (end > 0 && filePath.charCodeAt(end - 1) === 47 /* / */) end--;
	if (end === 0) return false;

	const start = filePath.lastIndexOf("/", end - 1) + 1;
	if (end - start < 8) return false;

	const first = filePath.charCodeAt(start);
	const foldsToS = first === 115 /* s */ || first === 83 /* S */ || first === 0x017f; /* ſ, folds to s */
	if (!foldsToS || filePath.charCodeAt(start + 6) !== 46 /* . */) return false;

	return EXTRA_FILE_NAME_PATTERN.test(filePath.slice(start, end));
}

/** The fixed scanner rules that apply to any path relative to the scan root. */
export function isIgnoredFixedPath(relativePath: string): boolean {
	return isIgnoredRelativePath(relativePath) || matchesSampleFileName(relativePath);
}

/**
 * The scan root with trailing separators removed, computed once per root so
 * the per-file ignore pass can slice it instead of calling `relative`.
 * Undefined when the root has no usable prefix (empty or all separators):
 * those roots always take the `relative` path.
 */
function scanRootRelativePrefix(rootPath: string): string | undefined {
	let end = rootPath.length;
	while (end > 0 && rootPath.charCodeAt(end - 1) === 47 /* / */) end--;
	if (end === 0) return rootPath === "/" ? "" : undefined;

	return rootPath.slice(0, end);
}

/**
 * The part of `filePath` under `rootPrefix`, when that slice is exactly what
 * `relative(root, filePath)` returns (backslashes converted, as the caller
 * did). A dot segment or repeated separator in the slice would have been
 * resolved away by `relative`, so those paths return undefined and the
 * caller falls back to calling it.
 */
function slicedScanRelativePath(rootPrefix: string, filePath: string): string | undefined {
	if (sep !== "/") return undefined;
	if (!filePath.startsWith(rootPrefix)) return undefined;
	if (filePath.length === rootPrefix.length) return rootPrefix.length > 0 ? "" : undefined;
	if (filePath.charCodeAt(rootPrefix.length) !== 47 /* / */) return undefined;

	const relativePath = filePath.slice(rootPrefix.length + 1);
	if (!isNormalizedRelativePath(relativePath)) return undefined;
	if (!relativePath.includes("\\")) return relativePath;

	return relativePath.replaceAll("\\", "/");
}

function isIgnoredPath(filePath: string, rootPath: string, rootPrefix: string | undefined, patterns: readonly string[]): boolean {
	// An explicit `!defaults` entry opts out of the fixed rules; wildcard
	// patterns still apply, so a library can swap the defaults for its own list.
	const fixedRules = !patterns.includes(SCAN_DEFAULT_RULES_OPT_OUT);
	if (fixedRules) {
		// Globbed paths were built by joining the root, so the slice is the
		// common case; everything else keeps the exact `relative` result.
		let relativePath: string | undefined;
		if (rootPrefix !== undefined) relativePath = slicedScanRelativePath(rootPrefix, filePath);
		relativePath ??= relative(rootPath, filePath).replaceAll("\\", "/");
		if (isIgnoredFixedPath(relativePath)) return true;
	}

	const configured = fixedRules ? patterns : patterns.filter((pattern) => pattern !== SCAN_DEFAULT_RULES_OPT_OUT);

	return matchesIgnorePattern(filePath, rootPath, configured);
}

export const fileScannerService = new FileScannerService();
