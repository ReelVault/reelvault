import { rmSync } from "node:fs";
import { mkdir, readdir, rm } from "node:fs/promises";
import { join, sep } from "node:path";

import { Glob } from "bun";

import { type SystemResourcesService, systemResourcesService } from "@/config/system-resources.service";
import { mapConcurrent, PromiseTimeoutError } from "@/utils/async/promise.utils";
import { MIB } from "@/utils/bytes/bytes.utils";
import { createInFlightCache, MemoryCache } from "@/utils/cache/memory.cache";
import { isMissingFile } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { withStorageHealth } from "@/utils/storage/storage-health.ports";

import { statWithTimeout } from "./file.utils";
import {
	type ConfinedRealPath,
	type ConfinedRealPathResolver,
	createConfinedRealPathResolver,
	isCanonicalAbsolutePath,
	isVideoFile,
} from "./path.utils";

const logger = createLogger("DirUtils");

/**
 * Paths held while stat-ing a directory walk. The walk used to collect every
 * path first and stat them second, which doubled the peak for a large library;
 * a batch keeps the same concurrency without the full path array.
 */
const STAT_BATCH_SIZE = 512;

/** Removes a file or directory tree; a missing path is not an error. */
export function removeTree(path: string): Promise<void> {
	return rm(path, { recursive: true, force: true });
}

/**
 * Synchronous counterpart of `removeTree`; a missing path is not an error. Runtime update swaps never call it —
 * they rename doomed trees to the discard area and delete asynchronously. A caller that cannot await (test
 * cleanup, boot/shutdown scratch work) carries its own justification marker.
 */
// blocks: ok — definition of the synchronous recursive delete; every production caller is flagged on its own line
export function removeTreeSync(path: string): void {
	// blocks: ok — the synchronous recursive delete itself; production call sites must justify themselves
	rmSync(path, { recursive: true, force: true });
}

export interface ScannedFileEntry {
	filePath: string;
	size: number;
	mtimeMs: number;
}

/** One directory listing entry; the shape every readdir caller needs. */
export interface DirectoryEntry {
	name: string;
	isFile: boolean;
	isDirectory: boolean;
}

/** Reads a directory's entries with a deadline; throws when it cannot be read. */
export async function readDirectoryEntries(directory: string): Promise<DirectoryEntry[]> {
	// `readdir` has no abort parameter. A hung network mount would otherwise
	// hold sidecar reads, log walks and cache reconciliation forever.
	const entries = await withStorageHealth(directory, (target) => readdir(target, { withFileTypes: true }), {
		label: `readdir ${directory}`,
	});

	return entries.map((entry) => ({ name: entry.name, isFile: entry.isFile(), isDirectory: entry.isDirectory() }));
}

/** Reads a directory's entries, or undefined when it cannot be read. */
export async function listDirectoryEntries(directory: string): Promise<DirectoryEntry[] | undefined> {
	try {
		return await readDirectoryEntries(directory);
	} catch {
		return undefined;
	}
}

/**
 * A season pack is read once per episode — the sidecar documents, the
 * subtitles — so the listing was read from disk again for every episode of the
 * same season. A library holds thousands of directories, which made the old
 * 5s/64-entry cache miss almost every lookup. The entries now live for a full
 * minute with a budget sized for that many directories. A file dropped in
 * mid-scan is picked up by the next scan or refresh (the imports are
 * idempotent).
 */
const DIRECTORY_LISTING_TTL_MS = 60_000;
const DIRECTORY_LISTING_MAX_SIZE = 2_048;

/** 4 MiB per GiB: 4 MiB at 1 GiB, 8 MiB at 2 GiB and above — the previous fixed budget. The 4 MiB floor (also the unknown-RAM budget) still holds about 300 100-entry listings at roughly 14 KiB weighed each, far beyond one season pack's repeated lookups. */
export function directoryListingCacheBudget(resources: Pick<SystemResourcesService, "getRamScaled">): number {
	return resources.getRamScaled(4 * MIB, 4 * MIB, 8 * MIB);
}
/**
 * Heap allowance per entry beyond its name characters: the entry object, its
 * array slot and the string header. Names are weighed at 2 bytes per code
 * unit — the UTF-16 width a non-ASCII name takes — so one allowance covers
 * both widths. Measured against real readdir listings of 50k entries, the
 * old name-length-only weight under-weighed the heap by 2.6–14.4×; this
 * weight tracks it within roughly ±25% across short, typical, long and
 * non-ASCII names.
 */
const DIRECTORY_ENTRY_BYTES = 96;

/** Heap weight of one cached directory listing (see {@link DIRECTORY_ENTRY_BYTES}). */
export function weighDirectoryEntries(entries: readonly DirectoryEntry[]): number {
	let bytes = 0;
	for (const entry of entries) bytes += entry.name.length * 2 + DIRECTORY_ENTRY_BYTES;

	return bytes;
}

const directoryListingCache = new MemoryCache<DirectoryEntry[]>({
	ttlMs: DIRECTORY_LISTING_TTL_MS,
	maxSize: DIRECTORY_LISTING_MAX_SIZE,
	maxWeight: directoryListingCacheBudget(systemResourcesService),
	weigh: weighDirectoryEntries,
	name: "directory-listings",
});

/**
 * The entries of a directory, or undefined when it cannot be read — the caller
 * decides whether an unreadable directory is an empty one or an error. The
 * listing is cached for the directory listing TTL.
 */
const directoryListingLoads = createInFlightCache<DirectoryEntry[] | undefined>();

export async function listDirectoryEntriesCached(directory: string): Promise<DirectoryEntry[] | undefined> {
	const cached = directoryListingCache.get(directory);
	if (cached) return cached;

	// Concurrent episodes of the same season share one readdir instead of each
	// starting their own before the first listing lands in the cache.
	const result = await directoryListingLoads.getOrRun(directory, async () => await listDirectoryEntries(directory));
	if (result !== undefined) directoryListingCache.set(directory, result);

	return result;
}

/** Drops one cached directory listing, or every listing when no directory is given. */
export function invalidateDirectoryListingCache(directory?: string): void {
	if (directory === undefined) directoryListingCache.clear();
	else directoryListingCache.delete(directory);
}

export async function directoryExists(path: string): Promise<boolean> {
	try {
		const stats = await statWithTimeout(path);

		return stats.isDirectory();
	} catch (error) {
		// A hung stat must not wedge watcher reconciliation — report "not a
		// directory" so the caller records a failure and arms its fallback.
		if (error instanceof PromiseTimeoutError) {
			logger.warn("Directory existence check timed out", { directoryPath: path });
		}

		return false;
	}
}

export async function createDirectory(path: string, timeoutMs?: number): Promise<boolean> {
	try {
		// Bounded like every other storage operation on this path: a dead mount
		// must fail (and report false) instead of holding the caller forever.
		await withStorageHealth(path, (target) => mkdir(target, { recursive: true }), {
			label: `mkdir ${path}`,
			timeoutMs,
		});

		return true;
	} catch (error) {
		logger.error("Create directory error", error, { directoryPath: path });

		return false;
	}
}

export async function deleteDirectory(path: string, options?: { allowVideo?: boolean }): Promise<boolean> {
	try {
		if (!options?.allowVideo && (await containsVideoFile(path))) {
			logger.warn("Refusing to delete directory containing video files", { directoryPath: path });

			return false;
		}

		await removeTree(path);

		return true;
	} catch (error) {
		// A missing directory is already deleted — deleting is idempotent, so a
		// cleanup of an already-removed temp dir must not log an error.
		if (isMissingFile(error)) return true;

		logger.error("Delete directory error", error, { directoryPath: path });

		return false;
	}
}

export async function deleteTemporaryDirectory(path: string): Promise<boolean> {
	return await deleteDirectory(path, { allowVideo: true });
}

/**
 * A scan's entries plus whether the listing is the whole truth. `incomplete`
 * is set when the walk failed or a stat failed for a reason other than the
 * file being gone (a timeout on a slow mount must not read as "vanished") —
 * consumers that prune or delete based on the listing must not act on an
 * incomplete one. `walkFailed` says the walk itself failed; the legacy
 * wrappers discard entries then, as they always did.
 */
export interface DetailedScanResult<T> {
	entries: T[];
	incomplete: boolean;
	walkFailed: boolean;
}

function failedScan<T>(input: {
	basePath: string;
	extensions: readonly string[];
	maxDepth: number;
	signal: AbortSignal | undefined;
	error: unknown;
	entries: T[];
}): DetailedScanResult<T> {
	// An aborted scan is rethrown: the caller asked to stop.
	if (input.signal?.aborted) throw input.error;

	logger.error("Scan directory error", input.error, {
		directoryPath: input.basePath,
		extensions: input.extensions,
		maxDepth: input.maxDepth,
	});

	return { entries: input.entries, incomplete: true, walkFailed: true };
}

export async function scanFilesDetailed(
	basePath: string,
	extensions: readonly string[],
	maxDepth = 10,
	signal?: AbortSignal,
	options?: { dot?: boolean | undefined },
): Promise<DetailedScanResult<string>> {
	try {
		return { entries: await collectGlobPaths(basePath, extensions, maxDepth, signal, options), incomplete: false, walkFailed: false };
	} catch (error) {
		return failedScan({ basePath, extensions, maxDepth, signal, error, entries: [] });
	}
}

export async function scanFiles(
	basePath: string,
	extensions: readonly string[],
	maxDepth = 10,
	signal?: AbortSignal,
	options?: { dot?: boolean | undefined },
): Promise<string[]> {
	return (await scanFilesDetailed(basePath, extensions, maxDepth, signal, options)).entries;
}

export async function scanFilesWithStatsDetailed(
	basePath: string,
	extensions: readonly string[],
	maxDepth = 10,
	signal?: AbortSignal,
	options?: { dot?: boolean | undefined; maxBytes?: number | undefined },
): Promise<DetailedScanResult<ScannedFileEntry>> {
	const results: ScannedFileEntry[] = [];
	let statFailed = false;
	try {
		const ioConcurrency = systemResourcesService.getIoConcurrency();
		let batch: string[] = [];
		let totalBytes = 0;

		const flush = async (): Promise<void> => {
			if (batch.length === 0) return;

			const paths = batch;
			batch = [];
			const entries = await mapConcurrent(
				paths,
				ioConcurrency,
				async (fullPath) => {
					try {
						const fileStat = await statWithTimeout(fullPath);

						return {
							filePath: fullPath,
							size: fileStat.size,
							mtimeMs: Math.floor(fileStat.mtimeMs),
						};
					} catch (error) {
						// A file that vanished between listing and stat is skipped
						// silently; any other failure (a stat timeout on a slow
						// mount, a permission error) means the listing is incomplete.
						if (!(isMissingFile(error) || signal?.aborted)) statFailed = true;

						return null;
					}
				},
				signal,
			);
			for (const entry of entries) {
				if (entry) {
					results.push(entry);
					totalBytes += entry.size;
					// A capped caller reads only the crossing, so the rest of
					// this batch's entries are not returned either.
					if (options?.maxBytes !== undefined && totalBytes >= options.maxBytes) break;
				}
			}
		};

		for await (const fullPath of iterateGlob(basePath, extensions, maxDepth, signal, options)) {
			batch.push(fullPath);
			if (batch.length >= STAT_BATCH_SIZE) {
				await flush();
				// Early stop for budget-only callers: the walk ends once the
				// stat'd bytes reach the cap instead of stat-ing every file.
				if (options?.maxBytes !== undefined && totalBytes >= options.maxBytes) break;
			}
		}
		if (options?.maxBytes === undefined || totalBytes < options.maxBytes) await flush();

		return { entries: results, incomplete: statFailed, walkFailed: false };
	} catch (error) {
		return failedScan({ basePath, extensions, maxDepth, signal, error, entries: results });
	}
}

export async function scanFilesWithStats(
	basePath: string,
	extensions: readonly string[],
	maxDepth = 10,
	signal?: AbortSignal,
	options?: { dot?: boolean | undefined; maxBytes?: number | undefined },
): Promise<ScannedFileEntry[]> {
	const outcome = await scanFilesWithStatsDetailed(basePath, extensions, maxDepth, signal, options);

	return outcome.walkFailed ? [] : outcome.entries;
}

export async function listDirectories(basePath: string): Promise<string[]> {
	const entries = await listDirectoryEntries(basePath);

	return entries?.filter((entry) => entry.isDirectory).map((entry) => entry.name) ?? [];
}

const globCache = new MemoryCache<Glob>({ ttlMs: -1, maxSize: 32, name: "glob-pattern" });

function globForPattern(pattern: string): Glob {
	// Compiling a Glob is expensive and libraries contain thousands of
	// directories — reuse one instance per pattern.
	let glob = globCache.get(pattern);
	if (glob === null) {
		glob = new Glob(pattern);
		globCache.set(pattern, glob);
	}

	return glob;
}

/** `mp4` → `[mM][pP]4`, so the glob matches extensions in any letter case. */
/** Extension entries that are already glob fragments (e.g. "[mM][kK][vV]") are kept verbatim. */
const GLOB_PATTERN_CHARACTERS = /[[\]{}*?]/;

function foldExtensionCase(extension: string): string {
	const raw = extension.replace(".", "");
	// Callers may pass a ready-made glob fragment (e.g. "[mM][kK][vV]"); folding
	// its characters would corrupt it, so pattern entries are kept verbatim.
	if (GLOB_PATTERN_CHARACTERS.test(raw)) return raw;

	let folded = "";
	for (const character of raw.toLowerCase()) {
		folded += character >= "a" && character <= "z" ? `[${character}${character.toUpperCase()}]` : character;
	}

	return folded;
}

function getGlobsForExtensions(extensions: readonly string[], includeDotDotNames: boolean): Glob[] {
	const folded = extensions.map((extension) => foldExtensionCase(extension)).join(",");
	const globs = [globForPattern(`**/*.{${folded}}`)];
	// With dot:false the `*` above never matches a name starting with a dot —
	// not even `..foo`, which is not hidden. A literal `..` pattern finds
	// those names while single-dot hidden names stay excluded.
	if (includeDotDotNames) globs.push(globForPattern(`**/..*.{${folded}}`));

	return globs;
}

function collectGlobPaths(
	basePath: string,
	extensions: readonly string[],
	maxDepth: number,
	signal?: AbortSignal,
	options?: { dot?: boolean | undefined },
): Promise<string[]> {
	return Array.fromAsync(iterateGlob(basePath, extensions, maxDepth, signal, options));
}

/** Bounds escaped-link warnings per scan; an escaping tree may hold thousands of files. */
const ESCAPED_LINK_WARNING_LIMIT = 20;

/**
 * Paths held while confinement checks run for a glob batch. The checks are
 * bounded by IO concurrency; the batch only bounds how many globbed paths
 * wait before their admitted subset is yielded.
 */
const CONFINEMENT_BATCH_SIZE = 512;

/** Per-scan admission state: one root resolution and dedupe/warning counters shared by every glob of the scan. */
interface GlobAdmissionState {
	basePath: string;
	resolveConfined: ConfinedRealPathResolver;
	seenRealPaths: Set<string>;
	warnings: { escaped: number };
	ioConcurrency: number;
	signal?: AbortSignal | undefined;
}

/**
 * Decides one candidate whose confinement is already resolved: its real path
 * must stay inside `basePath` and not have been admitted before (the same
 * file reached through a link). Broken or vanished entries and duplicates
 * are skipped silently; an escaping real path is skipped with a bounded
 * warning. Decisions run in batch order in {@link admitBatch}, so the
 * dedupe winner and the warning order match a serial scan.
 */
function admitConfinedPath(
	fullPath: string,
	basePath: string,
	confined: ConfinedRealPath,
	seenRealPaths: Set<string>,
	warnings: { escaped: number },
): boolean {
	if (confined.status === "missing") return false;

	if (confined.status === "escaped") {
		if (warnings.escaped < ESCAPED_LINK_WARNING_LIMIT) {
			warnings.escaped++;
			logger.warn("Skipping file whose real path escapes the scan root", {
				directoryPath: basePath,
				filePath: fullPath,
				realPath: confined.path,
			});
		}

		return false;
	}

	if (seenRealPaths.has(confined.path)) return false;

	seenRealPaths.add(confined.path);

	return true;
}

/**
 * Admits one batch of globbed paths. The per-file confinement checks run
 * concurrently, bounded by IO concurrency; the decisions are then applied
 * in batch order, so admitted paths keep glob order regardless of which
 * check finished first.
 */
async function admitBatch(paths: readonly string[], state: GlobAdmissionState): Promise<string[]> {
	const confinedResults = await mapConcurrent(paths, state.ioConcurrency, (fullPath) => state.resolveConfined(fullPath), state.signal);
	const admitted: string[] = [];
	for (let index = 0; index < paths.length; index++) {
		const fullPath = paths[index];
		const confined = confinedResults[index];
		if (!(fullPath && confined)) continue;

		if (admitConfinedPath(fullPath, state.basePath, confined, state.seenRealPaths, state.warnings)) admitted.push(fullPath);
	}

	return admitted;
}

/**
 * The prefix a globbed relative path can be concatenated under instead of
 * `join`ed per file: a canonical absolute root (or `/`) plus an already
 * normalized relative path is the string `join` would return, without its
 * per-file normalization. Undefined when the root is not canonical, so those
 * scans keep calling `join`.
 */
function globJoinedPrefix(basePath: string): string | undefined {
	if (sep !== "/") return undefined;
	if (basePath === "/") return "";

	return isCanonicalAbsolutePath(basePath) ? basePath : undefined;
}

/**
 * Depth of a globbed relative path (separator count + 1) and whether it is
 * already normalized, from one scan: the depth test runs per file and the
 * normalized test before the join, and both walk every character. Depth
 * counts `/` only (the glob output separator); normalized splits on either
 * separator, exactly as `isNormalizedRelativePath` does.
 */
export function globRelativeScan(file: string): { depth: number; normalized: boolean } {
	let depth = 1;
	let normalized = true;
	let start = 0;
	for (let index = 0; index <= file.length; index++) {
		if (index < file.length) {
			const code = file.charCodeAt(index);
			if (code === 47 /* / */) depth++;
			else if (code !== 92 /* \ */) continue;
		}

		if (normalized && isUnnormalizedSegment(file, start, index - start)) normalized = false;
		start = index + 1;
	}

	return { depth, normalized };
}

/** True when the segment `file[start .. start+length)` is empty or a `.`/`..` segment. */
function isUnnormalizedSegment(file: string, start: number, length: number): boolean {
	if (length === 0) return true;
	if (length === 1) return file.charCodeAt(start) === 46; /* . */

	return length === 2 && file.charCodeAt(start) === 46 /* . */ && file.charCodeAt(start + 1) === 46; /* . */
}

/** Joins one globbed relative path under the scan root (see {@link globJoinedPrefix}). */
function joinGlobbedPath(basePath: string, joinedPrefix: string | undefined, file: string, normalized: boolean): string {
	if (joinedPrefix !== undefined && normalized) return `${joinedPrefix}/${file}`;

	return join(basePath, file);
}

/**
 * The concurrent `..`-name glob of a scan: its matches are collected while the
 * primary glob walks, so the second tree walk overlaps the first instead of
 * following it. The pump never rejects — a failure is stored in `error` for
 * the scan to throw once the primary walk has finished — and setting `stopped`
 * ends collection at the next match.
 */
interface DotDotMatchPump {
	matches: string[];
	error: unknown;
	hasError: boolean;
	stopped: boolean;
	done: Promise<void>;
}

function startDotDotMatchPump(
	glob: Glob,
	basePath: string,
	joinedPrefix: string | undefined,
	maxDepth: number,
	signal: AbortSignal | undefined,
): DotDotMatchPump {
	const pump: DotDotMatchPump = { matches: [], error: undefined, hasError: false, stopped: false, done: Promise.resolve() };
	pump.done = (async (): Promise<void> => {
		try {
			for await (const file of glob.scan({ cwd: basePath, onlyFiles: true, dot: false, followSymlinks: true })) {
				if (pump.stopped) break;
				signal?.throwIfAborted();
				const scan = globRelativeScan(file);
				if (scan.depth > maxDepth) continue;

				pump.matches.push(joinGlobbedPath(basePath, joinedPrefix, file, scan.normalized));
			}
		} catch (error) {
			pump.error = error;
			pump.hasError = true;
		}
	})();

	return pump;
}

/**
 * Yields each globbed file under its path as reached from `basePath`, after
 * confining its real path to `basePath` and deduping by that real path: a
 * broken or vanished entry is skipped, a target outside the root is skipped
 * (with a bounded warning), and a file reachable both directly and through a
 * link is yielded once. The confinement check runs after the glob walk, so
 * the walk itself can still descend an escaping directory — the caller's
 * per-path scan timeout (file scanner) and the depth filter bound that.
 *
 * With `dot: false` the `..`-name glob runs concurrently (see
 * {@link startDotDotMatchPump}); its buffered matches are admitted only after
 * the primary walk ends, so they keep their historical position after every
 * primary match — and win or lose dedupe against them exactly as before.
 */
async function* iterateGlob(
	basePath: string,
	extensions: readonly string[],
	maxDepth: number,
	signal?: AbortSignal,
	options?: { dot?: boolean | undefined },
): AsyncIterableIterator<string> {
	// dot defaults to false: dot-prefixed files AND directories are treated as
	// non-media (hidden OS artifacts). Internal sweeps over server-owned roots
	// (e.g. the images dir with its .tmp/.cache) opt back in via options.dot.
	const dot = options?.dot ?? false;
	const globs = getGlobsForExtensions(extensions, !dot);
	const [primaryGlob, dotDotGlob] = globs;
	if (!primaryGlob) return;
	// One resolver for the whole scan: the root realpath is paid once here
	// instead of once per file (see createConfinedRealPathResolver).
	const joinedPrefix = globJoinedPrefix(basePath);
	const admission: GlobAdmissionState = {
		basePath,
		resolveConfined: createConfinedRealPathResolver([basePath]),
		seenRealPaths: new Set<string>(),
		warnings: { escaped: 0 },
		ioConcurrency: systemResourcesService.getIoConcurrency(),
		signal,
	};
	const dotDotPump = dotDotGlob ? startDotDotMatchPump(dotDotGlob, basePath, joinedPrefix, maxDepth, signal) : undefined;
	let primaryFinished = false;
	try {
		let batch: string[] = [];
		for await (const file of primaryGlob.scan({ cwd: basePath, onlyFiles: true, dot, followSymlinks: true })) {
			if (signal?.aborted) throw signal.reason ?? new Error("Operation aborted");

			const scan = globRelativeScan(file);
			if (scan.depth > maxDepth) continue;

			batch.push(joinGlobbedPath(basePath, joinedPrefix, file, scan.normalized));
			if (batch.length >= CONFINEMENT_BATCH_SIZE) {
				const admitted = await admitBatch(batch, admission);
				batch = [];
				yield* admitted;
			}
		}
		if (batch.length > 0) {
			yield* await admitBatch(batch, admission);
		}
		primaryFinished = true;
	} finally {
		if (!primaryFinished && dotDotPump) dotDotPump.stopped = true;
	}
	if (!dotDotPump) return;

	await dotDotPump.done;
	if (dotDotPump.hasError) throw dotDotPump.error;

	for (let offset = 0; offset < dotDotPump.matches.length; offset += CONFINEMENT_BATCH_SIZE) {
		yield* await admitBatch(dotDotPump.matches.slice(offset, offset + CONFINEMENT_BATCH_SIZE), admission);
	}
}

async function containsVideoFile(path: string, maxDepth = 10, currentDepth = 0): Promise<boolean> {
	if (currentDepth >= maxDepth) return false;

	for (const entry of await readDirectoryEntries(path)) {
		const entryPath = join(path, entry.name);
		if (entry.isFile && isVideoFile(entryPath)) return true;

		if (entry.isDirectory && (await containsVideoFile(entryPath, maxDepth, currentDepth + 1))) return true;
	}

	return false;
}
