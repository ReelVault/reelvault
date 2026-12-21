import { basename, resolve } from "node:path";

import { systemResourcesService } from "@/config/system-resources.service";
import { collectKeysetPages } from "@/integrations/drizzle-orm/query/keyset/keyset-pages.utils";
import { episodeRangeSpan, parseFileName } from "@/modules/recognition/utils/recognition.utils";
import { databaseMaintenanceRepository } from "@/repositories/admin/database-maintenance.repository";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { linkSignals, throwIfAborted } from "@/utils/async/cancellation.utils";
import { createLoopYielder } from "@/utils/async/event-loop.utils";
import { createSemaphore, mapConcurrent } from "@/utils/async/promise.utils";
import { toDomainError } from "@/utils/errors/domain.errors";
import type { ScannedFileEntry } from "@/utils/filesystem/directory.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";

import { fileScannerService, type ScanWithStatsResult } from "./disk/file.scanner";
import { type RemovalGuard, removalGuard } from "./disk/removal.guard";
import { type StaleArtifactCleaner, staleArtifactCleaner } from "./processing/stale-artifact.cleaner";
import type { LibraryScanResult, LibraryType } from "./scanner.types";
import {
	filterPathsWithinRoots,
	isPathWithinRoots,
	rootPathPrefixes,
	rootPathRange,
	SCAN_YIELD_CHECK_EVERY,
	SCAN_YIELD_SLICE_MS,
	statChangedPath,
} from "./utils/scanner.utils";

/** Rows read per keyset page while diffing a library against disk. */
const SCAN_DB_PAGE_SIZE = 5000;

/**
 * DB pages buffered while filesystem discovery runs (whole-library and
 * multi-root scans only; single-root scans keep the path-range read). The
 * producer pauses when this many pages are buffered, so at most
 * `SCAN_DB_BUFFER_PAGES * SCAN_DB_PAGE_SIZE` stat rows (20,000) are held in
 * memory waiting for discovery to finish — the remaining pages stream
 * through the same bound after discovery completes.
 */
const SCAN_DB_BUFFER_PAGES = 4;

/** Above this many concrete paths a full path walk is cheaper than the per-file diff. */
export const MAX_CHANGED_SCAN_PATHS = 256;

/**
 * Superset gate for `episodeRangeSpan(parseFileName(name))`: a span requires an
 * `episodeEnd`, which the parser reads only from the range tail of
 * `SERIES_PATTERN`'s marker — `s\d+e\d+`/`\d+x\d+` plus a `-e?`/`[._ ]{1,2}e`/`e`
 * separator and digits (first alternative). `parseFileName` can also join a
 * marker and its tail across a stripped provider tag, which only happens when
 * a `[`/`{`/`(` is present (second alternative); its extension strip removes
 * only a suffix, so it joins nothing. Names that fail the gate therefore have
 * no span; names that pass are parsed exactly as before.
 */
const EPISODE_RANGE_PREFILTER = /(?:(?:s\d{1,4}e\d{1,4}|\d{1,2}x\d{1,2})(?:-e?|[._ ]{1,2}e|e)\d|[[{(])/i;

/**
 * One pass over the on-disk list: unknown paths are new, and a TV range file
 * that owns fewer rows than its name spans is re-ingested so the missing
 * episodes get their rows (idempotent: existing rows conflict-do-nothing). Uses
 * the same capped span as the processor, so an over-long "range" treated as
 * scene noise is never re-read.
 */
async function collectNewFiles(
	filesOnDisk: Iterable<string>,
	type: LibraryType,
	pathCounts: ReadonlyMap<string, number>,
): Promise<string[]> {
	const newFiles: string[] = [];
	const yieldLoop = createLoopYielder(SCAN_YIELD_SLICE_MS, { checkEvery: SCAN_YIELD_CHECK_EVERY, primitive: "turn" });
	for (const filePath of filesOnDisk) {
		const rowCount = pathCounts.get(filePath);
		if (rowCount === undefined) {
			newFiles.push(filePath);
		} else if (type === "tv_show") {
			const name = basename(filePath);
			if (EPISODE_RANGE_PREFILTER.test(name)) {
				const span = episodeRangeSpan(parseFileName(name));
				if (span !== undefined && span > rowCount) newFiles.push(filePath);
			}
		}

		const handedBack = yieldLoop();
		if (handedBack) await handedBack;
	}

	return newFiles;
}

interface ScanStatRow {
	id: string;
	filePath: string;
	size: number | null;
	sourceMtimeMs: number | null;
}

interface ScanDiff {
	pathCounts: Map<string, number>;
	removedAll: string[];
	changedFiles: string[];
	unchangedPaths: Set<string>;
	existingCountInRoots: number;
}

/** One diff accumulator shared by the full walk and the changed-path scan. */
interface ScanDiffAccumulator {
	diff: ScanDiff;
	rootPrefixes: string[] | undefined;
}

function createDiffAccumulator(roots?: readonly string[]): ScanDiffAccumulator {
	return {
		diff: { pathCounts: new Map(), removedAll: [], changedFiles: [], unchangedPaths: new Set(), existingCountInRoots: 0 },
		rootPrefixes: roots && roots.length > 0 ? rootPathPrefixes(roots) : undefined,
	};
}

/** Adds one page of DB rows to the diff; without roots every row counts as existing. */
function accumulateDiff(
	accumulator: ScanDiffAccumulator,
	rows: readonly ScanStatRow[],
	statsByPath: ReadonlyMap<string, { size: number; mtimeMs: number }>,
): void {
	const { diff, rootPrefixes } = accumulator;
	for (const row of rows) {
		if (!rootPrefixes || isPathWithinRoots(row.filePath, rootPrefixes)) diff.existingCountInRoots++;
		diff.pathCounts.set(row.filePath, (diff.pathCounts.get(row.filePath) ?? 0) + 1);
		const diskStat = statsByPath.get(row.filePath);
		if (!diskStat) {
			diff.removedAll.push(row.filePath);
			continue;
		}
		if (row.size !== diskStat.size || row.sourceMtimeMs !== diskStat.mtimeMs) diff.changedFiles.push(row.id);
		else diff.unchangedPaths.add(row.filePath);
	}
}

/** The single path range for a one-root scan, or `undefined` for a whole-library walk. */
function scanRootPathRange(roots: readonly string[]): { lowerBound: string; upperBound: string } | undefined {
	const root = roots.length === 1 ? roots[0] : undefined;

	return root === undefined ? undefined : rootPathRange(root);
}

/**
 * Pages fetched from the DB while discovery is still running. The producer
 * fills `pages` up to the semaphore bound and then waits; the consumer (which
 * starts only once discovery has produced its map) drains pages in fetch
 * order, releasing one slot per page. Producer failures are recorded in
 * `error` instead of rejecting, so the promise never floats unhandled: the
 * consumer rethrows it after discovery succeeds, and a discovery failure
 * discards it — exactly the precedence of the sequential walk, where the DB
 * was never read when discovery failed.
 */
interface BufferedScanPages {
	pages: ScanStatRow[][];
	slots: ReturnType<typeof createSemaphore>;
	stop: AbortController;
	done: boolean;
	hasError: boolean;
	error: unknown;
	notifyWaiter: (() => void) | undefined;
}

function createBufferedScanPages(): BufferedScanPages {
	return {
		pages: [],
		slots: createSemaphore(SCAN_DB_BUFFER_PAGES),
		stop: new AbortController(),
		done: false,
		hasError: false,
		error: undefined,
		notifyWaiter: undefined,
	};
}

function wakePageWaiter(buffer: BufferedScanPages): void {
	const waiter = buffer.notifyWaiter;
	buffer.notifyWaiter = undefined;
	waiter?.();
}

/** Resolves on the next pushed page or on producer settle; the consumer is the only waiter. */
function waitForBufferedPage(buffer: BufferedScanPages): Promise<void> {
	return new Promise<void>((_resolve) => {
		buffer.notifyWaiter = _resolve;
	});
}

/**
 * Takes one buffer slot, waking on caller abort or internal stop. A caller
 * abort rethrows as the usual `CancellationError`; an internal stop (discovery
 * failed) reports `false` so the producer settles quietly.
 */
async function acquireBufferSlot(buffer: BufferedScanPages, signal: AbortSignal | undefined): Promise<boolean> {
	const bufferSignal = signal ? linkSignals(signal, buffer.stop.signal) : buffer.stop.signal;
	try {
		await buffer.slots.acquire(bufferSignal);
	} catch {
		throwIfAborted(signal);

		return false;
	}

	return true;
}

/** Fetches DB pages into the buffer until done, stopped, aborted, or failed; never rejects. */
async function bufferScanPages(
	buffer: BufferedScanPages,
	findPage: (cursor: string | undefined, limit: number) => Promise<ScanStatRow[]>,
	signal: AbortSignal | undefined,
): Promise<void> {
	const yieldLoop = createLoopYielder(SCAN_YIELD_SLICE_MS);
	let cursor: string | undefined;
	try {
		for (;;) {
			throwIfAborted(signal);
			if (buffer.stop.signal.aborted) return;
			if (!(await acquireBufferSlot(buffer, signal))) return;
			let rows: ScanStatRow[];
			try {
				rows = await findPage(cursor, SCAN_DB_PAGE_SIZE);
			} catch (error) {
				buffer.slots.release();
				throw error;
			}
			if (rows.length === 0) {
				buffer.slots.release();
				break;
			}
			buffer.pages.push(rows);
			wakePageWaiter(buffer);
			if (rows.length < SCAN_DB_PAGE_SIZE) break;
			const lastId = rows.at(-1)?.id;
			if (!lastId) break;
			cursor = lastId;
			const handedBack = yieldLoop();
			if (handedBack) await handedBack;
		}
	} catch (error) {
		buffer.hasError = true;
		buffer.error = error;
	} finally {
		buffer.done = true;
		wakePageWaiter(buffer);
	}
}

/** Accumulates buffered pages in fetch order once discovery has produced its map. */
async function drainBufferedScanPages(
	buffer: BufferedScanPages,
	statsByPath: ReadonlyMap<string, { size: number; mtimeMs: number }>,
	roots: readonly string[],
	signal: AbortSignal | undefined,
): Promise<ScanDiff> {
	const accumulator = createDiffAccumulator(roots);
	const yieldLoop = createLoopYielder(SCAN_YIELD_SLICE_MS);
	for (;;) {
		throwIfAborted(signal);
		const rows = buffer.pages.shift();
		if (rows) {
			buffer.slots.release();
			accumulateDiff(accumulator, rows, statsByPath);
			const handedBack = yieldLoop();
			if (handedBack) await handedBack;
			continue;
		}
		if (buffer.hasError) throw buffer.error;
		if (buffer.done) break;
		await waitForBufferedPage(buffer);
	}
	throwIfAborted(signal);

	return accumulator.diff;
}

interface ServiceDependencies {
	findStatsPage: typeof mediaRepository.findStatsByLibraryIdPage;
	findStatsPathPage: typeof mediaRepository.findStatsByLibraryIdPathPage;
	findStatsByPaths: (libraryId: string, filePaths: string[]) => Promise<ScanStatRow[]>;
	/** Bounded stat of one changed path; `null` means the path is gone. */
	statChangedPath: (filePath: string) => Promise<{ size: number; mtimeMs: number; isFile: boolean } | null>;
	discover: (paths: string[], signal?: AbortSignal) => Promise<ScanWithStatsResult>;
	guard: Pick<RemovalGuard, "assess">;
	cleaner: Pick<StaleArtifactCleaner, "cleanup">;
	optimizeDatabase: () => void;
}

const defaultDependencies: ServiceDependencies = {
	findStatsPage: (libraryId, cursor, limit) => mediaRepository.findStatsByLibraryIdPage(libraryId, cursor, limit),
	findStatsPathPage: (query) => mediaRepository.findStatsByLibraryIdPathPage(query),
	findStatsByPaths: async (libraryId, filePaths) => await mediaRepository.findByLibraryAndPaths({ libraryId, filePaths }),
	statChangedPath,
	discover: async (paths, signal) => await fileScannerService.scanWithStatsDetailed({ paths, signal }),
	guard: removalGuard,
	cleaner: staleArtifactCleaner,
	optimizeDatabase: () => databaseMaintenanceRepository.optimize(),
};

export class ScannerService {
	readonly serviceName = "ScannerService";
	readonly logger = createLogger("ScannerService");

	private readonly dependencies: ServiceDependencies;

	constructor(dependencies: ServiceDependencies = defaultDependencies) {
		this.dependencies = dependencies;
	}

	/**
	 * Keyset-pages the DB rows so a large library never blocks the event loop in
	 * one query; yields between pages. Only the on-disk side needs a map.
	 */
	private async collectDatabaseStats(
		libraryId: string,
		statsByPath: ReadonlyMap<string, { size: number; mtimeMs: number }>,
		roots: readonly string[],
		signal?: AbortSignal,
	): Promise<ScanDiff> {
		// The mass-removal ratio must compare candidates with the rows under the
		// scanned roots, not the whole library: a path-scoped scan of one small
		// path could otherwise purge it while staying under the library-wide half.
		const accumulator = createDiffAccumulator(roots);
		const yieldLoop = createLoopYielder(SCAN_YIELD_SLICE_MS);
		const range = scanRootPathRange(roots);
		if (range) {
			// Single-root scans read only the rows under the root, by `file_path`
			// range; the JS root filter in accumulateDiff still decides which of
			// those rows count as existing, exactly as the whole-library walk did.
			let afterFilePath: string | undefined;
			let afterId: string | undefined;
			for (;;) {
				throwIfAborted(signal);
				const rows = await this.dependencies.findStatsPathPage({ libraryId, ...range, afterFilePath, afterId, limit: SCAN_DB_PAGE_SIZE });
				if (rows.length === 0) break;

				accumulateDiff(accumulator, rows, statsByPath);
				if (rows.length < SCAN_DB_PAGE_SIZE) break;

				const last = rows.at(-1);
				if (!last) break;

				afterFilePath = last.filePath;
				afterId = last.id;
				const handedBack = yieldLoop();
				if (handedBack) await handedBack;
			}
		} else {
			await collectKeysetPages({
				pageSize: SCAN_DB_PAGE_SIZE,
				beforePage: () => throwIfAborted(signal),
				fetchPage: (cursor) => this.dependencies.findStatsPage(libraryId, cursor, SCAN_DB_PAGE_SIZE),
				onPage: (rows) => accumulateDiff(accumulator, rows, statsByPath),
				betweenPages: () => yieldLoop(),
			});
		}

		return accumulator.diff;
	}

	/**
	 * Whole-library/multi-root diff: DB pages are buffered concurrently with
	 * discovery and accumulated once the on-disk map exists. Discovery runs
	 * first in the join, so its error (including a caller abort) wins exactly
	 * as in the sequential walk, and the producer is always settled before
	 * this returns or throws — no page fetch outlives the scan.
	 */
	private async collectDatabaseStatsOverlappingDiscovery(
		libraryId: string,
		roots: readonly string[],
		signal: AbortSignal | undefined,
		discovery: Promise<ScanWithStatsResult>,
	): Promise<{ statsByPath: Map<string, ScannedFileEntry>; diff: ScanDiff; incompleteRoots: string[] }> {
		const buffer = createBufferedScanPages();
		const producer = bufferScanPages(buffer, (cursor, limit) => this.dependencies.findStatsPage(libraryId, cursor, limit), signal);
		let statsByPath: Map<string, ScannedFileEntry>;
		let incompleteRoots: string[];
		try {
			({ entries: statsByPath, incompleteRoots } = await discovery);
		} catch (error) {
			buffer.stop.abort();
			await producer;
			throw error;
		}
		try {
			throwIfAborted(signal);
			const diff = await drainBufferedScanPages(buffer, statsByPath, roots, signal);

			return { statsByPath, diff, incompleteRoots };
		} catch (error) {
			buffer.stop.abort();
			await producer;
			throw error;
		}
	}

	async scanPaths(libraryId: string, type: LibraryType, paths?: string[], signal?: AbortSignal): Promise<LibraryScanResult> {
		return await runSafely(
			this,
			"scanPaths",
			async () => {
				throwIfAborted(signal);
				const scanStartedAt = performance.now();
				const effectivePaths = paths ?? [];

				this.logger.info("Library scan started", { libraryId, type, pathCount: effectivePaths.length });
				if (effectivePaths.length === 0) {
					this.logger.warn("No paths provided for scanning");

					return {
						filePaths: [],
						newFilePaths: [],
						changedMediaFileIds: [],
						unchangedFilePaths: [],
						removedFilePaths: [],
						incompleteRoots: [],
					};
				}

				let statsByPath: Map<string, ScannedFileEntry>;
				let diff: ScanDiff;
				let incompleteRoots: string[];
				if (scanRootPathRange(effectivePaths)) {
					// Single-root scans keep the sequential path-range read.
					({ entries: statsByPath, incompleteRoots } = await this.dependencies.discover(effectivePaths, signal));
					diff = await this.collectDatabaseStats(libraryId, statsByPath, effectivePaths, signal);
				} else {
					// Discovery starts first, so a synchronous discovery failure
					// still reads no DB pages, as before.
					const discovery = this.dependencies.discover(effectivePaths, signal);
					({ statsByPath, diff, incompleteRoots } = await this.collectDatabaseStatsOverlappingDiscovery(
						libraryId,
						effectivePaths,
						signal,
						discovery,
					));
				}

				return await this.finishScan({ libraryId, type, roots: effectivePaths, statsByPath, diff, incompleteRoots, signal, scanStartedAt });
			},
			{
				customThrow: (error) => toDomainError(error, `Library scan failed: ${libraryId}`, "scan.failed"),
				logContext: { libraryId, type },
			},
		);
	}

	/**
	 * Diffs only the files a watcher reported. Anything not in the set stays out of
	 * the stat, DB and enqueue work; an unresolvable event (directory, too many
	 * paths, path outside the root) drops back to the ordinary path walk.
	 */
	async scanChangedPaths(
		libraryId: string,
		type: LibraryType,
		roots: string[],
		changedPaths: readonly string[],
		signal?: AbortSignal,
	): Promise<LibraryScanResult> {
		return await runSafely(
			this,
			"scanChangedPaths",
			async () => {
				throwIfAborted(signal);
				const scanStartedAt = performance.now();
				const candidates = [...new Set(changedPaths.map((filePath) => resolve(filePath)))];
				const effectivePaths = filterPathsWithinRoots(candidates, roots);
				if (roots.length === 0 || effectivePaths.length === 0 || effectivePaths.length > MAX_CHANGED_SCAN_PATHS) {
					return await this.scanPaths(libraryId, type, roots, signal);
				}

				const stats = await mapConcurrent(
					effectivePaths,
					systemResourcesService.getIoConcurrency(),
					async (filePath) => ({ filePath, stat: await this.dependencies.statChangedPath(filePath) }),
					signal,
				);
				const statsByPath = new Map<string, ScannedFileEntry>();
				let ambiguous = false;
				for (const { filePath, stat } of stats) {
					if (stat === null) continue;
					// A directory event is a rename of a whole tree, not one file.
					if (!stat.isFile) {
						ambiguous = true;
						break;
					}
					statsByPath.set(filePath, { filePath, size: stat.size, mtimeMs: Math.floor(stat.mtimeMs) });
				}
				if (ambiguous) return await this.scanPaths(libraryId, type, roots, signal);

				const rows = await this.dependencies.findStatsByPaths(libraryId, effectivePaths);
				const accumulator = createDiffAccumulator();
				accumulateDiff(accumulator, rows, statsByPath);
				return await this.finishScan({
					libraryId,
					type,
					roots,
					statsByPath,
					diff: accumulator.diff,
					// A changed-paths scan stats exactly the paths it was given;
					// a stat miss there is a deleted file, not an incomplete root.
					incompleteRoots: [],
					signal,
					scanStartedAt,
					// The untouched rows were seen on the last full scan, so they are
					// still expected on disk. Otherwise a lone deletion would look
					// like a mass removal to the guard and never be purged.
					filesOnDiskCount: Math.max(statsByPath.size, rows.length),
				});
			},
			{
				customThrow: (error) => toDomainError(error, `Library scan failed: ${libraryId}`, "scan.failed"),
				logContext: { libraryId, type, changedPaths: changedPaths.length },
			},
		);
	}

	/** Shared removal guard, cleanup, maintenance and result shape for both diff shapes. */
	private async finishScan(input: {
		libraryId: string;
		type: LibraryType;
		roots: string[];
		statsByPath: Map<string, ScannedFileEntry>;
		diff: ScanDiff;
		incompleteRoots: string[];
		signal?: AbortSignal | undefined;
		scanStartedAt: number;
		filesOnDiskCount?: number | undefined;
	}): Promise<LibraryScanResult> {
		const { libraryId, type, roots, statsByPath, diff, incompleteRoots, signal, scanStartedAt } = input;
		const { pathCounts, removedAll, changedFiles, unchangedPaths, existingCountInRoots } = diff;
		const newFiles = await collectNewFiles(statsByPath.keys(), type, pathCounts);

		const removedCandidates = filterPathsWithinRoots(removedAll, roots);
		throwIfAborted(signal);

		const { removedFiles, storageUnavailable, massRemoval, skipRemovals } = await this.dependencies.guard.assess({
			libraryId,
			candidates: removedCandidates,
			roots,
			existingCount: existingCountInRoots,
			filesOnDiskCount: input.filesOnDiskCount ?? statsByPath.size,
			signal,
		});

		if (massRemoval) {
			this.logger.error(
				"Refusing to remove library records — the scan found drastically fewer files than the database. Likely a transient storage failure.",
				{
					libraryId,
					existingRecords: existingCountInRoots,
					filesOnDisk: statsByPath.size,
					removalCandidates: removedFiles.length,
				},
			);
		}

		if (storageUnavailable) {
			this.logger.error("Refusing to remove library records — some paths could not be stat'ed (storage unavailable / permissions).", {
				libraryId,
				removalCandidates: removedFiles.length,
			});
		}

		this.logger.debug("Database comparison completed", {
			libraryId,
			newFiles: newFiles.length,
			removedFiles: removedFiles.length,
			massRemoval,
			storageUnavailable,
			changedFiles: changedFiles.length,
			durationMs: Math.round(performance.now() - scanStartedAt),
		});

		if (removedFiles.length > 0 && !skipRemovals) {
			await this.dependencies.cleaner.cleanup(libraryId, removedFiles, signal);
		}

		// Only what was actually cleaned up counts as removed - a skipped removal
		// (mass-removal guard / unavailable storage) removed nothing.
		const removedFilePaths = skipRemovals ? [] : removedFiles;

		if (incompleteRoots.length > 0) {
			this.logger.warn("Library scan completed with incomplete roots — their listings are partial, not empty", {
				libraryId,
				incompleteRoots,
			});
		}

		this.logger.info("Library scan processing completed", {
			libraryId,
			discoveredFiles: statsByPath.size,
			newFiles: newFiles.length,
			changedFiles: changedFiles.length,
			removedFiles: removedFilePaths.length,
			incompleteRoots: incompleteRoots.length,
			durationMs: Math.round(performance.now() - scanStartedAt),
		});

		// Refresh planner statistics only when rows actually moved. An unchanged
		// scan (a watcher event for a file nobody touched) must not churn the DB.
		if (newFiles.length > 0 || changedFiles.length > 0 || removedFilePaths.length > 0) {
			this.dependencies.optimizeDatabase();
		}

		// The worker still needs the full list for scan-finding pruning and
		// its scanned count; build it once, after the diff, not alongside it.
		return {
			filePaths: [...statsByPath.keys()],
			newFilePaths: newFiles,
			changedMediaFileIds: changedFiles,
			unchangedFilePaths: [...unchangedPaths],
			removedFilePaths,
			incompleteRoots,
		};
	}
}

export const scannerService = new ScannerService();
