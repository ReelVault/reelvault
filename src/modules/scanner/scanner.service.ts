import { basename } from "node:path";
import { sleep } from "bun";
import { collectKeysetPages } from "@/integrations/drizzle-orm/query/keyset/keyset-pages.utils";
import { episodeRangeSpan, parseFileName } from "@/modules/recognition/utils/recognition.utils";
import { databaseMaintenanceRepository } from "@/repositories/database-maintenance.repository";
import { mediaRepository } from "@/repositories/media-files.repository";
import { throwIfAborted } from "@/utils/cancellation.utils";
import type { ScannedFileEntry } from "@/utils/directory.utils";
import { toDomainError } from "@/utils/domain.errors";
import { createLogger } from "@/utils/logger.utils";
import { runSafely } from "@/utils/safe-execute.utils";
import { fileScannerService } from "./disk/file.scanner";
import { type RemovalGuard, removalGuard } from "./disk/removal.guard";
import { type StaleArtifactCleaner, staleArtifactCleaner } from "./processing/stale-artifact.cleaner";
import type { LibraryScanResult, LibraryType } from "./scanner.types";
import { filterPathsWithinRoots, isPathWithinRoots, rootPathPrefixes, SCAN_YIELD_INTERVAL } from "./utils/scanner.utils";

/** Rows read per keyset page while diffing a library against disk. */
const SCAN_DB_PAGE_SIZE = 5000;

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

interface ServiceDependencies {
	findStatsPage: typeof mediaRepository.findStatsByLibraryIdPage;
	discover: (paths: string[], signal?: AbortSignal) => Promise<Map<string, ScannedFileEntry>>;
	guard: Pick<RemovalGuard, "assess">;
	cleaner: Pick<StaleArtifactCleaner, "cleanup">;
	optimizeDatabase: () => void;
}

const defaultDependencies: ServiceDependencies = {
	findStatsPage: (libraryId, cursor, limit) => mediaRepository.findStatsByLibraryIdPage(libraryId, cursor, limit),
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
				const { pathCounts, removedAll, changedFiles, unchangedFilePaths, existingCountInRoots } = await this.collectDatabaseStats(
					libraryId,
					statsByPath,
					effectivePaths,
					signal,
				);

				const newFiles = await collectNewFiles(statsByPath.keys(), type, pathCounts);

				const removedCandidates = filterPathsWithinRoots(removedAll, effectivePaths);
				throwIfAborted(signal);

				const { removedFiles, storageUnavailable, massRemoval, skipRemovals } = await this.dependencies.guard.assess({
					libraryId,
					candidates: removedCandidates,
					roots: effectivePaths,
					existingCount: existingCountInRoots,
					filesOnDiskCount: statsByPath.size,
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

				// A scan can add/remove many rows; refresh planner statistics so the
				// paginated browse path keeps using the composite indexes. `optimize`
				// re-analyses only the changed tables instead of the whole schema.
				this.dependencies.optimizeDatabase();

				// The worker still needs the full list for scan-finding pruning and
				// its scanned count; build it once, after the diff, not alongside it.
				return {
					filePaths: [...statsByPath.keys()],
					newFilePaths: newFiles,
					changedMediaFileIds: changedFiles,
					unchangedFilePaths,
					removedFilePaths,
				};
			},
			{
				customThrow: (error) => toDomainError(error, `Library scan failed: ${libraryId}`, "scan.failed"),
				logContext: { libraryId, type },
			},
		);
	}
}

export const scannerService = new ScannerService();
