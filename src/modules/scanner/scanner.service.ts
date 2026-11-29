import { basename, resolve } from "node:path";
import { sleep } from "bun";
import { systemResourcesService } from "@/config/system-resources.service";
import { collectKeysetPages } from "@/integrations/drizzle-orm/query/keyset/keyset-pages.utils";
import { episodeRangeSpan, parseFileName } from "@/modules/recognition/utils/recognition.utils";
import { databaseMaintenanceRepository } from "@/repositories/database-maintenance.repository";
import { mediaRepository } from "@/repositories/media-files.repository";
import { throwIfAborted } from "@/utils/cancellation.utils";
import type { ScannedFileEntry } from "@/utils/directory.utils";
import { toDomainError } from "@/utils/domain.errors";
import { getFileStats } from "@/utils/file.utils";
import { createLogger } from "@/utils/logger.utils";
import { mapConcurrent } from "@/utils/promise.utils";
import { runSafely } from "@/utils/safe-execute.utils";
import { fileScannerService } from "./disk/file.scanner";
import { type RemovalGuard, removalGuard } from "./disk/removal.guard";
import { type StaleArtifactCleaner, staleArtifactCleaner } from "./processing/stale-artifact.cleaner";
import type { LibraryScanResult, LibraryType } from "./scanner.types";
import { filterPathsWithinRoots, isPathWithinRoots, rootPathPrefixes, SCAN_YIELD_INTERVAL } from "./utils/scanner.utils";

/** Rows read per keyset page while diffing a library against disk. */
const SCAN_DB_PAGE_SIZE = 5000;

/** Above this many concrete paths a full path walk is cheaper than the per-file diff. */
export const MAX_CHANGED_SCAN_PATHS = 256;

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
	let processed = 0;
	for (const filePath of filesOnDisk) {
		const rowCount = pathCounts.get(filePath);
		if (rowCount === undefined) {
			newFiles.push(filePath);
		} else if (type === "tv_show") {
			const span = episodeRangeSpan(parseFileName(basename(filePath)));
			if (span !== undefined && span > rowCount) newFiles.push(filePath);
		}

		processed++;
		if (processed % SCAN_YIELD_INTERVAL === 0) await sleep(0);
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
	unchangedFilePaths: string[];
	existingCountInRoots: number;
}

/** Diffs the rows of the changed paths against the stats gathered for those paths only. */
function diffChangedRows(rows: readonly ScanStatRow[], statsByPath: ReadonlyMap<string, ScannedFileEntry>): ScanDiff {
	const pathCounts = new Map<string, number>();
	const removedAll: string[] = [];
	const changedFiles: string[] = [];
	const unchangedPaths = new Set<string>();
	for (const row of rows) {
		pathCounts.set(row.filePath, (pathCounts.get(row.filePath) ?? 0) + 1);
		const diskStat = statsByPath.get(row.filePath);
		if (!diskStat) {
			removedAll.push(row.filePath);
			continue;
		}
		if (row.size !== diskStat.size || row.sourceMtimeMs !== diskStat.mtimeMs) changedFiles.push(row.id);
		else unchangedPaths.add(row.filePath);
	}

	return { pathCounts, removedAll, changedFiles, unchangedFilePaths: [...unchangedPaths], existingCountInRoots: rows.length };
}

interface ServiceDependencies {
	findStatsPage: typeof mediaRepository.findStatsByLibraryIdPage;
	findStatsByPaths: (libraryId: string, filePaths: string[]) => Promise<ScanStatRow[]>;
	/** Bounded stat of one changed path; `null` means the path is gone. */
	statChangedPath: (filePath: string) => Promise<{ size: number; mtimeMs: number; isFile: boolean } | null>;
	discover: (paths: string[], signal?: AbortSignal) => Promise<Map<string, ScannedFileEntry>>;
	guard: Pick<RemovalGuard, "assess">;
	cleaner: Pick<StaleArtifactCleaner, "cleanup">;
	optimizeDatabase: () => void;
}

const defaultDependencies: ServiceDependencies = {
	findStatsPage: (libraryId, cursor, limit) => mediaRepository.findStatsByLibraryIdPage(libraryId, cursor, limit),
	findStatsByPaths: async (libraryId, filePaths) => await mediaRepository.findByLibraryAndPaths({ libraryId, filePaths }),
	statChangedPath: async (filePath) => {
		const fileStat = await getFileStats(filePath);

		return fileStat === null ? null : { size: fileStat.size, mtimeMs: fileStat.mtimeMs, isFile: fileStat.isFile() };
	},
	discover: async (paths, signal) => await fileScannerService.scanWithStatsMap({ paths, signal }),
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
	): Promise<{
		pathCounts: Map<string, number>;
		removedAll: string[];
		changedFiles: string[];
		unchangedFilePaths: string[];
		existingCountInRoots: number;
	}> {
		const pathCounts = new Map<string, number>();
		const removedAll: string[] = [];
		const changedFiles: string[] = [];
		const unchangedPaths = new Set<string>();
		// The mass-removal ratio must compare candidates with the rows under the
		// scanned roots, not the whole library: a path-scoped scan of one small
		// path could otherwise purge it while staying under the library-wide half.
		const rootPrefixes = rootPathPrefixes(roots);
		let existingCountInRoots = 0;
		await collectKeysetPages({
			pageSize: SCAN_DB_PAGE_SIZE,
			beforePage: () => throwIfAborted(signal),
			fetchPage: (cursor) => this.dependencies.findStatsPage(libraryId, cursor, SCAN_DB_PAGE_SIZE),
			onPage: (rows) => {
				for (const row of rows) {
					if (isPathWithinRoots(row.filePath, rootPrefixes)) existingCountInRoots++;
					pathCounts.set(row.filePath, (pathCounts.get(row.filePath) ?? 0) + 1);
					const diskStat = statsByPath.get(row.filePath);
					if (!diskStat) {
						removedAll.push(row.filePath);
						continue;
					}

					if (row.size !== diskStat.size || row.sourceMtimeMs !== diskStat.mtimeMs) {
						changedFiles.push(row.id);
					} else {
						unchangedPaths.add(row.filePath);
					}
				}
			},
			betweenPages: () => sleep(0),
		});

		return { pathCounts, removedAll, changedFiles, unchangedFilePaths: [...unchangedPaths], existingCountInRoots };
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

					return { filePaths: [], newFilePaths: [], changedMediaFileIds: [], unchangedFilePaths: [], removedFilePaths: [] };
				}

				const statsByPath = await this.dependencies.discover(effectivePaths, signal);
				const diff = await this.collectDatabaseStats(libraryId, statsByPath, effectivePaths, signal);

				return await this.finishScan({ libraryId, type, roots: effectivePaths, statsByPath, diff, signal, scanStartedAt });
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
				return await this.finishScan({
					libraryId,
					type,
					roots,
					statsByPath,
					diff: diffChangedRows(rows, statsByPath),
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
		signal?: AbortSignal | undefined;
		scanStartedAt: number;
		filesOnDiskCount?: number | undefined;
	}): Promise<LibraryScanResult> {
		const { libraryId, type, roots, statsByPath, diff, signal, scanStartedAt } = input;
		const { pathCounts, removedAll, changedFiles, unchangedFilePaths, existingCountInRoots } = diff;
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

		this.logger.info("Library scan processing completed", {
			libraryId,
			discoveredFiles: statsByPath.size,
			newFiles: newFiles.length,
			changedFiles: changedFiles.length,
			removedFiles: removedFilePaths.length,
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
			unchangedFilePaths,
			removedFilePaths,
		};
	}
}

export const scannerService = new ScannerService();
