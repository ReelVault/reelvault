import { count, inArray, sql } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { runInTransaction } from "@/integrations/drizzle-orm/query/transaction.utils";
import {
	addSummaryDelta,
	defineCatalogSummaryCounter,
	diffSummaryCounters,
	type SummaryCounterDrift,
	summaryIncrementSet,
} from "@/repositories/shared/summary-counter.factory";

export interface MediaFileStatsRow {
	libraryId: string;
	size: number | null;
	movieId: string | null;
	episodeId: string | null;
	qualityTag: string | null;
}

/** The columns that make a {@link MediaFileStatsRow}; every delete path selects this same set. */
export const mediaFileStatsColumns = {
	libraryId: schema.mediaFiles.libraryId,
	size: schema.mediaFiles.size,
	movieId: schema.mediaFiles.movieId,
	episodeId: schema.mediaFiles.episodeId,
	qualityTag: schema.mediaFiles.qualityTag,
};

export interface CatalogMediaStats {
	fileCount: number;
	totalSize: number;
	movieCount: number;
	episodeCount: number;
	qualityCount: number;
}

interface MediaStatsDelta {
	libraryId: string;
	fileCount: number;
	totalSize: number;
	movieCount: number;
	episodeCount: number;
	qualityCount: number;
}

const MEDIA_STAT_KEYS = ["fileCount", "totalSize", "movieCount", "episodeCount", "qualityCount"] as const;
type MediaStatKey = (typeof MEDIA_STAT_KEYS)[number];

function emptyDelta(libraryId: string): MediaStatsDelta {
	return { libraryId, fileCount: 0, totalSize: 0, movieCount: 0, episodeCount: 0, qualityCount: 0 };
}

function emptyCatalogStats(): CatalogMediaStats {
	return { fileCount: 0, totalSize: 0, movieCount: 0, episodeCount: 0, qualityCount: 0 };
}

function rowDelta(row: MediaFileStatsRow, sign: 1 | -1): MediaStatsDelta {
	return {
		libraryId: row.libraryId,
		fileCount: sign,
		totalSize: sign * (row.size ?? 0),
		movieCount: sign * Number(Boolean(row.movieId)),
		episodeCount: sign * Number(Boolean(row.episodeId)),
		qualityCount: sign * Number(Boolean(row.qualityTag)),
	};
}

/** Catalog-wide counters, read from the live media files. Shared by drift checks. */
async function readLiveCatalogMediaStats(tx?: DatabaseTransaction): Promise<Readonly<Record<MediaStatKey, number>>> {
	const client = databaseFactory.getClient({ tx });
	const [row] = await client
		.select({
			fileCount: sql<number>`count(*)`.mapWith(Number),
			totalSize: sql<number>`coalesce(sum(${schema.mediaFiles.size}), 0)`.mapWith(Number),
			movieCount: sql<number>`count(${schema.mediaFiles.movieId})`.mapWith(Number),
			episodeCount: sql<number>`count(${schema.mediaFiles.episodeId})`.mapWith(Number),
			qualityCount: sql<number>`count(${schema.mediaFiles.qualityTag})`.mapWith(Number),
		})
		.from(schema.mediaFiles);

	return row ?? emptyCatalogStats();
}

const catalogMediaCounter = defineCatalogSummaryCounter({
	tableName: "catalogMediaStats",
	idColumn: schema.catalogMediaStats.id,
	columnKeys: MEDIA_STAT_KEYS,
	columns: {
		fileCount: schema.catalogMediaStats.fileCount,
		totalSize: schema.catalogMediaStats.totalSize,
		movieCount: schema.catalogMediaStats.movieCount,
		episodeCount: schema.catalogMediaStats.episodeCount,
		qualityCount: schema.catalogMediaStats.qualityCount,
	},
	emptyStat: emptyCatalogStats,
	toInsertValues: (stat) => ({
		id: 1,
		fileCount: stat.fileCount,
		totalSize: stat.totalSize,
		movieCount: stat.movieCount,
		episodeCount: stat.episodeCount,
		qualityCount: stat.qualityCount,
	}),
	readLiveStats: readLiveCatalogMediaStats,
});

/**
 * True after the boot backfill created the catalog row; before that reads and writes use the live scan.
 * A non-transactional answer is pinned, so the boot sequence's follow-up
 * {@link initializeCatalogMediaStatsCache} does not re-read the row; a
 * transactional read sees uncommitted state and pins nothing.
 */
export async function hasCatalogMediaStats(tx?: DatabaseTransaction): Promise<boolean> {
	return await catalogMediaCounter.has(tx);
}

/** Pins the boot answer once if no read already did, so per-write delta checks no longer re-read the row. */
export async function initializeCatalogMediaStatsCache(): Promise<void> {
	await catalogMediaCounter.initializeCache();
}

/** A rebuild creates the summary; the write is committed before this runs. */
export function markCatalogMediaStatsPresent(): void {
	catalogMediaCounter.markPresent();
}

/** Forgets the answer after the database file is replaced by a restore. */
export function resetCatalogMediaStatsCache(): void {
	catalogMediaCounter.resetCache();
}

export async function getCatalogMediaStats(tx?: DatabaseTransaction): Promise<CatalogMediaStats | undefined> {
	return await catalogMediaCounter.get(tx);
}

export async function getLibraryMediaStats(
	libraryIds: readonly string[],
	tx?: DatabaseTransaction,
): Promise<Map<string, { fileCount: number; totalSize: number }>> {
	const result = new Map<string, { fileCount: number; totalSize: number }>();
	if (libraryIds.length === 0) return result;

	const client = databaseFactory.getClient({ tx });
	const rows = await client
		.select({
			libraryId: schema.libraryMediaStats.libraryId,
			fileCount: schema.libraryMediaStats.fileCount,
			totalSize: schema.libraryMediaStats.totalSize,
		})
		.from(schema.libraryMediaStats)
		.where(inArray(schema.libraryMediaStats.libraryId, [...libraryIds]));

	for (const row of rows) result.set(row.libraryId, { fileCount: row.fileCount, totalSize: row.totalSize });

	return result;
}

async function applyLibraryDelta(delta: MediaStatsDelta, tx?: DatabaseTransaction): Promise<void> {
	const client = databaseFactory.getClient({ tx });
	await client
		.insert(schema.libraryMediaStats)
		.values(delta)
		.onConflictDoUpdate({
			target: schema.libraryMediaStats.libraryId,
			set: summaryIncrementSet(
				MEDIA_STAT_KEYS,
				{
					fileCount: schema.libraryMediaStats.fileCount,
					totalSize: schema.libraryMediaStats.totalSize,
					movieCount: schema.libraryMediaStats.movieCount,
					episodeCount: schema.libraryMediaStats.episodeCount,
					qualityCount: schema.libraryMediaStats.qualityCount,
				},
				delta,
			),
		});
}

async function applyDeltaToBoth(delta: MediaStatsDelta, tx?: DatabaseTransaction): Promise<void> {
	await applyLibraryDelta(delta, tx);
	await catalogMediaCounter.applyDelta(delta, tx);
}

/**
 * Adds (`sign = 1`) or removes (`sign = -1`) the counters for one or more media
 * files. No-op until the boot backfill created the summary, which keeps tests
 * that seed media files directly on the live fallback.
 */
export async function applyMediaFileStats(rows: readonly MediaFileStatsRow[], sign: 1 | -1, tx?: DatabaseTransaction): Promise<void> {
	if (rows.length === 0 || !(await hasCatalogMediaStats(tx))) return;

	const byLibrary = new Map<string, MediaStatsDelta>();
	const total = emptyDelta("");
	for (const row of rows) {
		const delta = rowDelta(row, sign);
		const target = byLibrary.get(delta.libraryId) ?? emptyDelta(delta.libraryId);
		addSummaryDelta(target, delta, 1, MEDIA_STAT_KEYS);
		byLibrary.set(delta.libraryId, target);
		addSummaryDelta(total, delta, 1, MEDIA_STAT_KEYS);
	}

	for (const delta of byLibrary.values()) await applyLibraryDelta(delta, tx);
	await catalogMediaCounter.applyDelta(total, tx);
}

/** Updates only `media_files.file_size` after a technical refresh. */
export async function applyMediaFileSizeDelta(libraryId: string, sizeDelta: number, tx?: DatabaseTransaction): Promise<void> {
	if (sizeDelta === 0 || !(await hasCatalogMediaStats(tx))) return;
	const delta = { ...emptyDelta(libraryId), totalSize: sizeDelta };
	await applyDeltaToBoth(delta, tx);
}

/** Updates only the quality-tag counter after an edit or a technical refresh. */
export async function applyMediaFileQualityDelta(libraryId: string, qualityDelta: number, tx?: DatabaseTransaction): Promise<void> {
	if (qualityDelta === 0 || !(await hasCatalogMediaStats(tx))) return;
	const delta = { ...emptyDelta(libraryId), qualityCount: qualityDelta };
	await applyDeltaToBoth(delta, tx);
}

/** Updates only the movie/episode counters after a reassign. */
export async function applyMediaFileFlagDelta(
	libraryId: string,
	movieDelta: number,
	episodeDelta: number,
	tx?: DatabaseTransaction,
): Promise<void> {
	if ((movieDelta === 0 && episodeDelta === 0) || !(await hasCatalogMediaStats(tx))) return;
	const delta = { ...emptyDelta(libraryId), movieCount: movieDelta, episodeCount: episodeDelta };
	await applyDeltaToBoth(delta, tx);
}

/** Seeds the summary once, and serves as the repair path after a drift report. */
export async function rebuildMediaStats(tx?: DatabaseTransaction): Promise<void> {
	await runInTransaction(tx, async (runTx) => {
		const client = databaseFactory.getClient({ tx: runTx });
		await client.delete(schema.libraryMediaStats);
		await client.insert(schema.libraryMediaStats).select(
			client
				.select({
					libraryId: schema.mediaFiles.libraryId,
					fileCount: count().as("file_count"),
					totalSize: sql<number>`coalesce(sum(${schema.mediaFiles.size}), 0)`.mapWith(Number).as("total_size"),
					movieCount: count(schema.mediaFiles.movieId).as("movie_count"),
					episodeCount: count(schema.mediaFiles.episodeId).as("episode_count"),
					qualityCount: count(schema.mediaFiles.qualityTag).as("quality_count"),
				})
				.from(schema.mediaFiles)
				.groupBy(schema.mediaFiles.libraryId),
		);
		await rebuildCatalogFromLibraries(runTx);
	});
	if (!tx) markCatalogMediaStatsPresent();
}

/** Sums the per-library rows into the catalog-wide counters. */
async function readLibraryMediaStatsSums(tx?: DatabaseTransaction): Promise<Readonly<Record<MediaStatKey, number>>> {
	const client = databaseFactory.getClient({ tx });
	const [row] = await client
		.select({
			fileCount: sql<number>`coalesce(sum(${schema.libraryMediaStats.fileCount}), 0)`.mapWith(Number),
			totalSize: sql<number>`coalesce(sum(${schema.libraryMediaStats.totalSize}), 0)`.mapWith(Number),
			movieCount: sql<number>`coalesce(sum(${schema.libraryMediaStats.movieCount}), 0)`.mapWith(Number),
			episodeCount: sql<number>`coalesce(sum(${schema.libraryMediaStats.episodeCount}), 0)`.mapWith(Number),
			qualityCount: sql<number>`coalesce(sum(${schema.libraryMediaStats.qualityCount}), 0)`.mapWith(Number),
		})
		.from(schema.libraryMediaStats);

	return row ?? emptyCatalogStats();
}

/** Recomputes the global row from the per-library rows (used after a library deletion). */
export async function rebuildCatalogFromLibraries(tx?: DatabaseTransaction): Promise<void> {
	const sums = await readLibraryMediaStatsSums(tx);
	// A caller-owned transaction has not committed yet; its owner invalidates the cache.
	await catalogMediaCounter.replaceStats(sums, tx);
}

async function readStoredLibraryMediaStats(): Promise<Map<string, Record<MediaStatKey, number>>> {
	const client = databaseFactory.getClient();
	const rows = await client
		.select({
			libraryId: schema.libraryMediaStats.libraryId,
			fileCount: schema.libraryMediaStats.fileCount,
			totalSize: schema.libraryMediaStats.totalSize,
			movieCount: schema.libraryMediaStats.movieCount,
			episodeCount: schema.libraryMediaStats.episodeCount,
			qualityCount: schema.libraryMediaStats.qualityCount,
		})
		.from(schema.libraryMediaStats);

	return new Map(rows.map((row) => [row.libraryId, row]));
}

async function readLiveLibraryMediaStats(): Promise<Map<string, Record<MediaStatKey, number>>> {
	const client = databaseFactory.getClient();
	const rows = await client
		.select({
			libraryId: schema.mediaFiles.libraryId,
			fileCount: sql<number>`count(*)`.mapWith(Number),
			totalSize: sql<number>`coalesce(sum(${schema.mediaFiles.size}), 0)`.mapWith(Number),
			movieCount: sql<number>`count(${schema.mediaFiles.movieId})`.mapWith(Number),
			episodeCount: sql<number>`count(${schema.mediaFiles.episodeId})`.mapWith(Number),
			qualityCount: sql<number>`count(${schema.mediaFiles.qualityTag})`.mapWith(Number),
		})
		.from(schema.mediaFiles)
		.groupBy(schema.mediaFiles.libraryId);

	return new Map(rows.map((row) => [row.libraryId, row]));
}

/** Per-library counters that disagree with the live media files; a missing row counts as zeroes. */
async function findLibraryMediaStatsDifferences(): Promise<string[]> {
	const [stored, live] = await Promise.all([readStoredLibraryMediaStats(), readLiveLibraryMediaStats()]);
	const libraryIds = [...new Set([...stored.keys(), ...live.keys()])].toSorted();
	const differences: string[] = [];
	for (const libraryId of libraryIds) {
		const summary = stored.get(libraryId) ?? emptyCatalogStats();
		const liveStats = live.get(libraryId) ?? emptyCatalogStats();
		differences.push(...diffSummaryCounters(MEDIA_STAT_KEYS, summary, liveStats, `${libraryId}.`));
	}

	return differences;
}

/**
 * Catalog and per-library counters that disagree with the live media files.
 * An absent catalog summary is pre-backfill state, not drift.
 */
export async function findMediaStatsDrift(): Promise<SummaryCounterDrift> {
	const summary = await getCatalogMediaStats();
	if (!summary) return { count: 0, differences: [] };

	const [catalogDrift, libraryDifferences] = await Promise.all([catalogMediaCounter.findDrift(), findLibraryMediaStatsDifferences()]);
	const differences = [...catalogDrift.differences, ...libraryDifferences];

	return { count: differences.length, differences };
}
