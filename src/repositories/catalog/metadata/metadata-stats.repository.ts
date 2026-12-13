import { and, eq, inArray, isNotNull, lt, sql } from "drizzle-orm";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { forEachChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";
import { runInTransaction } from "@/integrations/drizzle-orm/query/transaction.utils";
import { REVIEW_MATCH_SCORE } from "@/utils/media/media-match/score.matcher";

/** The three metadata columns the dashboard counters follow. */
export interface MetadataStatsRow {
	type: "movie" | "tv_show";
	matchScore: number | null;
	hasMissingTranslation: boolean;
	/**
	 * Stored title and sort-title override, present when the row was read from
	 * the database. The rematch writer derives the stored sort keys from them in
	 * the same statement that rewrites the title, so it needs no extra read.
	 * Counter-only rows built by hand omit them; `statsOf` ignores both.
	 */
	title?: string | undefined;
	sortTitle?: string | null | undefined;
}

export interface CatalogMetadataStats {
	totalCount: number;
	moviesCount: number;
	tvShowsCount: number;
	lowConfidenceCount: number;
	missingTranslationCount: number;
}

type MetadataStatsDelta = CatalogMetadataStats;

const STAT_COLUMNS = ["totalCount", "moviesCount", "tvShowsCount", "lowConfidenceCount", "missingTranslationCount"] as const;

function emptyDelta(): MetadataStatsDelta {
	return {
		totalCount: 0,
		moviesCount: 0,
		tvShowsCount: 0,
		lowConfidenceCount: 0,
		missingTranslationCount: 0,
	};
}

function statsOf(row: MetadataStatsRow): MetadataStatsDelta {
	return {
		totalCount: 1,
		moviesCount: Number(row.type === "movie"),
		tvShowsCount: Number(row.type === "tv_show"),
		lowConfidenceCount: Number(row.matchScore !== null && row.matchScore < REVIEW_MATCH_SCORE),
		missingTranslationCount: Number(row.hasMissingTranslation),
	};
}

function addStats(target: MetadataStatsDelta, source: MetadataStatsDelta, sign: 1 | -1): void {
	for (const column of STAT_COLUMNS) target[column] += sign * source[column];
}

function isEmptyDelta(delta: MetadataStatsDelta): boolean {
	return STAT_COLUMNS.every((column) => delta[column] === 0);
}

/** Presence of the one summary row; `undefined` means the boot backfill has not run yet. */
let catalogMetadataStatsPresent: boolean | undefined;

async function readCatalogMetadataStatsPresence(tx?: DatabaseTransaction): Promise<boolean> {
	const client = databaseFactory.getClient({ tx });
	const rows = await client
		.select({ id: schema.catalogMetadataStats.id })
		.from(schema.catalogMetadataStats)
		.where(eq(schema.catalogMetadataStats.id, 1))
		.limit(1);

	return rows.length > 0;
}

/**
 * True after the boot backfill created the row; before that writers and reads use the live aggregate.
 * A non-transactional answer is pinned, so the boot sequence's follow-up
 * {@link initializeCatalogMetadataStatsCache} does not re-read the row; a
 * transactional read sees uncommitted state and pins nothing.
 */
export async function hasCatalogMetadataStats(tx?: DatabaseTransaction): Promise<boolean> {
	if (catalogMetadataStatsPresent !== undefined) return catalogMetadataStatsPresent;

	const present = await readCatalogMetadataStatsPresence(tx);
	if (!tx) catalogMetadataStatsPresent = present;

	return present;
}

/** Pins the boot answer once if no read already did, so per-write delta checks no longer probe the row. */
export async function initializeCatalogMetadataStatsCache(): Promise<void> {
	if (catalogMetadataStatsPresent !== undefined) return;

	catalogMetadataStatsPresent = await readCatalogMetadataStatsPresence();
}

/** A rebuild creates the summary; its write is committed before this runs. */
export function markCatalogMetadataStatsPresent(): void {
	catalogMetadataStatsPresent = true;
}

/** Forgets the answer after the database file is replaced by a restore. */
export function resetCatalogMetadataStatsCache(): void {
	catalogMetadataStatsPresent = undefined;
}

export async function getCatalogMetadataStats(tx?: DatabaseTransaction): Promise<CatalogMetadataStats | undefined> {
	const client = databaseFactory.getClient({ tx });
	const [row] = await client
		.select({
			totalCount: schema.catalogMetadataStats.totalCount,
			moviesCount: schema.catalogMetadataStats.moviesCount,
			tvShowsCount: schema.catalogMetadataStats.tvShowsCount,
			lowConfidenceCount: schema.catalogMetadataStats.lowConfidenceCount,
			missingTranslationCount: schema.catalogMetadataStats.missingTranslationCount,
		})
		.from(schema.catalogMetadataStats)
		.where(eq(schema.catalogMetadataStats.id, 1))
		.limit(1);

	return row;
}

/** Reads the three counters of one metadata row, for writers that replace its values. */
export async function readMetadataStatsRow(metadataId: string, tx?: DatabaseTransaction): Promise<MetadataStatsRow | undefined> {
	const client = databaseFactory.getClient({ tx });
	const [row] = await client
		.select({
			type: schema.metadata.type,
			matchScore: schema.metadata.matchScore,
			hasMissingTranslation: schema.metadata.hasMissingTranslation,
			title: schema.metadata.title,
			sortTitle: schema.metadata.sortTitle,
		})
		.from(schema.metadata)
		.where(eq(schema.metadata.id, metadataId))
		.limit(1);

	return row;
}

/** Reads the counters of several rows, for delete writers that need the removed values. */
export async function readMetadataStatsRows(
	metadataIds: readonly string[],
	tx?: DatabaseTransaction,
): Promise<Map<string, MetadataStatsRow>> {
	const rows = new Map<string, MetadataStatsRow>();
	await forEachChunked(metadataIds, async (chunk) => {
		const client = databaseFactory.getClient({ tx });
		const found = await client
			.select({
				id: schema.metadata.id,
				type: schema.metadata.type,
				matchScore: schema.metadata.matchScore,
				hasMissingTranslation: schema.metadata.hasMissingTranslation,
				title: schema.metadata.title,
				sortTitle: schema.metadata.sortTitle,
			})
			.from(schema.metadata)
			.where(inArray(schema.metadata.id, chunk));
		for (const { id, ...stats } of found) rows.set(id, stats);
	});

	return rows;
}

async function applyDelta(delta: MetadataStatsDelta, tx?: DatabaseTransaction): Promise<void> {
	if (isEmptyDelta(delta) || !(await hasCatalogMetadataStats(tx))) return;

	const client = databaseFactory.getClient({ tx });
	await client
		.insert(schema.catalogMetadataStats)
		.values({ id: 1, ...delta })
		.onConflictDoUpdate({
			target: schema.catalogMetadataStats.id,
			set: {
				totalCount: sql`${schema.catalogMetadataStats.totalCount} + ${delta.totalCount}`,
				moviesCount: sql`${schema.catalogMetadataStats.moviesCount} + ${delta.moviesCount}`,
				tvShowsCount: sql`${schema.catalogMetadataStats.tvShowsCount} + ${delta.tvShowsCount}`,
				lowConfidenceCount: sql`${schema.catalogMetadataStats.lowConfidenceCount} + ${delta.lowConfidenceCount}`,
				missingTranslationCount: sql`${schema.catalogMetadataStats.missingTranslationCount} + ${delta.missingTranslationCount}`,
			},
		});
}

/** Adds (`sign = 1`) or removes (`sign = -1`) the counters for one or more metadata rows. */
export async function applyMetadataStats(rows: readonly MetadataStatsRow[], sign: 1 | -1, tx?: DatabaseTransaction): Promise<void> {
	if (rows.length === 0) return;

	const delta = emptyDelta();
	for (const row of rows) addStats(delta, statsOf(row), sign);
	await applyDelta(delta, tx);
}

/** Applies the difference between a row's previous and current counters in one upsert. */
export async function applyMetadataStatsChange(
	before: MetadataStatsRow | undefined,
	after: MetadataStatsRow | undefined,
	tx?: DatabaseTransaction,
): Promise<void> {
	const delta = emptyDelta();
	if (before) addStats(delta, statsOf(before), -1);
	if (after) addStats(delta, statsOf(after), 1);
	await applyDelta(delta, tx);
}

/** Adds the one counter a missing-translation flag flip changes, for writers that settle the flag without reading the row. */
export async function applyMissingTranslationDelta(tx?: DatabaseTransaction): Promise<void> {
	await applyDelta({ ...emptyDelta(), missingTranslationCount: 1 }, tx);
}

/** Current counter values, read from the live metadata rows. Shared by rebuild and drift checks. */
async function readLiveMetadataStats(tx?: DatabaseTransaction): Promise<CatalogMetadataStats> {
	const client = databaseFactory.getClient({ tx });
	const [row] = await client
		.select({
			totalCount: sql<number>`count(*)`.mapWith(Number),
			moviesCount: sql<number>`coalesce(sum(case when ${schema.metadata.type} = 'movie' then 1 else 0 end), 0)`.mapWith(Number),
			tvShowsCount: sql<number>`coalesce(sum(case when ${schema.metadata.type} = 'tv_show' then 1 else 0 end), 0)`.mapWith(Number),
			lowConfidenceCount: sql<number>`coalesce(sum(case when ${and(
				isNotNull(schema.metadata.matchScore),
				lt(schema.metadata.matchScore, REVIEW_MATCH_SCORE),
			)} then 1 else 0 end), 0)`.mapWith(Number),
			missingTranslationCount:
				sql<number>`coalesce(sum(case when ${schema.metadata.hasMissingTranslation} = 1 then 1 else 0 end), 0)`.mapWith(Number),
		})
		.from(schema.metadata);

	return row ?? emptyDelta();
}

/** Seeds the summary once, and serves as the repair path after a drift report. */
export async function rebuildMetadataStats(tx?: DatabaseTransaction): Promise<void> {
	await runInTransaction(tx, async (runTx) => {
		const stats = await readLiveMetadataStats(runTx);
		const client = databaseFactory.getClient({ tx: runTx });
		await client
			.insert(schema.catalogMetadataStats)
			.values({ id: 1, ...stats })
			.onConflictDoUpdate({
				target: schema.catalogMetadataStats.id,
				set: {
					totalCount: stats.totalCount,
					moviesCount: stats.moviesCount,
					tvShowsCount: stats.tvShowsCount,
					lowConfidenceCount: stats.lowConfidenceCount,
					missingTranslationCount: stats.missingTranslationCount,
				},
			});
	});
	if (!tx) markCatalogMetadataStatsPresent();
}

/**
 * Counters that disagree with the live rows. `count` is the number of wrong
 * counters; zero means every writer path kept the summary current. An absent
 * summary is pre-backfill state, not drift.
 */
export async function findMetadataStatsDrift(): Promise<{ count: number; differences: string[] }> {
	const summary = await getCatalogMetadataStats();
	if (!summary) return { count: 0, differences: [] };

	const live = await readLiveMetadataStats();
	const differences: string[] = [];
	for (const column of STAT_COLUMNS) {
		if (summary[column] !== live[column]) differences.push(`${column}: summary ${summary[column]}, live ${live[column]}`);
	}

	return { count: differences.length, differences };
}
