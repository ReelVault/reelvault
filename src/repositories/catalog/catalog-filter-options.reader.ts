// awaits: sequential-file — the filter-option reads are synchronous SQLite work; the loop hand-back between them is the point
import type { CatalogFilterLibraryOption, CatalogFilterOption, CatalogFilterOptions } from "@reelvault/sdk/common";
import { and, eq, isNotNull, ne, sql } from "drizzle-orm";
import type { SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { buildContentRatingPolicyFilter, type ContentRatingPolicyFilter } from "@/repositories/catalog/metadata-filters.utils";
import { metadataReleaseYear } from "@/repositories/catalog/metadata/release-year.utils";
import { resolutionBucketExpression } from "@/repositories/media/filters.utils";
import { createLoopYielder } from "@/utils/async/event-loop.utils";

type FilterValues = Omit<CatalogFilterOptions, "updatedAt">;

interface CountRow {
	value: string;
	count: number;
}

/** A value the catalog can be filtered by, counted over distinct titles. */
function titleOptions(rows: ReadonlyArray<CountRow & { label?: string }>): CatalogFilterOption[] {
	const options: CatalogFilterOption[] = [];
	for (const row of rows) {
		if (row.value.length === 0 || row.count <= 0) continue;
		if (row.label === undefined) options.push({ value: row.value, count: row.count });
		else options.push({ value: row.value, label: row.label, count: row.count });
	}

	return options.toSorted((left, right) => (left.label ?? left.value).localeCompare(right.label ?? right.value));
}

/** Only titles with a file can appear in a catalog list, so only their values are offered. */
const titledWithFiles = sql`exists (select 1 from ${schema.mediaFiles} where ${schema.mediaFiles.metadataId} = ${schema.metadata.id})`;

/** The same transfer characteristics and Dolby Vision marker the `hdr` filter probes. */
const hdr10 = sql`lower(${schema.mediaFileVideoStreams.colorTransfer}) = 'smpte2084'`;
const hlg = sql`lower(${schema.mediaFileVideoStreams.colorTransfer}) = 'arib-std-b67'`;
const dolbyVision = sql`${schema.mediaFileVideoStreams.doviProfile} is not null`;
const anyHdr = sql`(${hdr10}) or (${hlg}) or (${dolbyVision})`;

/** Same buckets the `resolution` filter uses, defined once in the filter module. */
const resolutionBucket = resolutionBucketExpression(schema.mediaFileVideoStreams.height);

type ValueStream = SQLiteTable & { mediaFileId: SQLiteColumn };

/** One grouped query per stream table: distinct titles per lowercased codec or language. */
async function streamValues(table: ValueStream, column: SQLiteColumn): Promise<CatalogFilterOption[]> {
	const rows = await databaseFactory
		.getClient()
		.select({
			value: sql<string>`lower(${column})`,
			count: sql<number>`count(distinct ${schema.mediaFiles.metadataId})`.mapWith(Number),
		})
		.from(table)
		.innerJoin(schema.mediaFiles, eq(schema.mediaFiles.id, table.mediaFileId))
		.where(and(isNotNull(column), ne(column, "")))
		.groupBy(sql`lower(${column})`);

	return titleOptions(rows);
}

async function readGenres(): Promise<CatalogFilterOption[]> {
	const rows = await databaseFactory
		.getClient()
		.select({
			value: schema.genres.id,
			label: schema.genres.name,
			count: sql<number>`count(distinct ${schema.mediaFiles.metadataId})`.mapWith(Number),
		})
		.from(schema.genres)
		.innerJoin(schema.metadataGenres, eq(schema.metadataGenres.genreId, schema.genres.id))
		.innerJoin(schema.mediaFiles, eq(schema.mediaFiles.metadataId, schema.metadataGenres.metadataId))
		.groupBy(schema.genres.id, schema.genres.name);

	return titleOptions(rows);
}

async function readLibraries(): Promise<CatalogFilterLibraryOption[]> {
	const rows = await databaseFactory
		.getClient()
		.select({
			id: schema.libraries.id,
			name: schema.libraries.name,
			count: sql<number>`count(distinct ${schema.mediaFiles.metadataId})`.mapWith(Number),
		})
		.from(schema.libraries)
		.innerJoin(schema.mediaFiles, eq(schema.mediaFiles.libraryId, schema.libraries.id))
		.groupBy(schema.libraries.id, schema.libraries.name);

	return rows.toSorted((left, right) => left.name.localeCompare(right.name));
}

interface MetadataFilterRow {
	year: number | null;
	status: string | null;
	count: number;
	minRating: number | null;
	maxRating: number | null;
}

interface MetadataFilterAccumulator {
	minYear: number | undefined;
	maxYear: number | undefined;
	minRating: number | undefined;
	maxRating: number | undefined;
	decades: Set<number>;
	statusCounts: Map<string, number>;
}

function addYearTo(accumulator: MetadataFilterAccumulator, row: MetadataFilterRow): void {
	if (row.year === null) return;
	accumulator.minYear = accumulator.minYear === undefined ? row.year : Math.min(accumulator.minYear, row.year);
	accumulator.maxYear = accumulator.maxYear === undefined ? row.year : Math.max(accumulator.maxYear, row.year);
	accumulator.decades.add(Math.trunc(row.year / 10) * 10);
}

function addRatingTo(accumulator: MetadataFilterAccumulator, row: MetadataFilterRow): void {
	if (row.minRating !== null) {
		accumulator.minRating = accumulator.minRating === undefined ? row.minRating : Math.min(accumulator.minRating, row.minRating);
	}
	if (row.maxRating !== null) {
		accumulator.maxRating = accumulator.maxRating === undefined ? row.maxRating : Math.max(accumulator.maxRating, row.maxRating);
	}
}

function addStatusTo(accumulator: MetadataFilterAccumulator, row: MetadataFilterRow): void {
	if (row.status === null || row.status.length === 0) return;
	accumulator.statusCounts.set(row.status, (accumulator.statusCounts.get(row.status) ?? 0) + row.count);
}

/** Marginalizes the grouped title rows into the year/rating ranges, decades and status counts. */
function marginalizeMetadataRows(rows: readonly MetadataFilterRow[]): Pick<FilterValues, "years" | "ratings" | "decades" | "statuses"> {
	const accumulator: MetadataFilterAccumulator = {
		minYear: undefined,
		maxYear: undefined,
		minRating: undefined,
		maxRating: undefined,
		decades: new Set(),
		statusCounts: new Map(),
	};
	for (const row of rows) {
		addYearTo(accumulator, row);
		addRatingTo(accumulator, row);
		addStatusTo(accumulator, row);
	}

	return {
		years: { min: accumulator.minYear ?? 0, max: accumulator.maxYear ?? 0 },
		ratings: { min: accumulator.minRating ?? 0, max: accumulator.maxRating ?? 0 },
		decades: [...accumulator.decades].toSorted((left, right) => left - right),
		statuses: titleOptions([...accumulator.statusCounts].map(([value, count]) => ({ value, count }))),
	};
}

/**
 * Years, decades, rating range and statuses ride one titledWithFiles pass,
 * grouped by year and status. The per-group rating min/max and title counts
 * marginalize exactly: global min/max are the extreme group extremes, a decade
 * is its years truncated to ten, and a status count sums its year groups.
 * Groups with no year or no status still contribute the values they carry.
 */
async function readMetadataFilterValues(): Promise<Pick<FilterValues, "years" | "ratings" | "decades" | "statuses">> {
	const rows = (await databaseFactory
		.getClient()
		.select({
			year: sql<number | null>`${metadataReleaseYear}`.mapWith(Number),
			status: schema.metadata.status,
			count: sql<number>`count(*)`.mapWith(Number),
			minRating: sql<number | null>`min(${schema.metadata.ratingValue})`.mapWith(Number),
			maxRating: sql<number | null>`max(${schema.metadata.ratingValue})`.mapWith(Number),
		})
		.from(schema.metadata)
		.where(titledWithFiles)
		.groupBy(metadataReleaseYear, schema.metadata.status)) as MetadataFilterRow[];

	return marginalizeMetadataRows(rows);
}

/** Rating range restricted to the titles the profile's content-rating ceiling allows. */
export async function readProfileCatalogRatings(policy: ContentRatingPolicyFilter): Promise<{ min: number; max: number }> {
	const [row] = await databaseFactory
		.getClient()
		.select({
			minRating: sql<number | null>`min(${schema.metadata.ratingValue})`.mapWith(Number),
			maxRating: sql<number | null>`max(${schema.metadata.ratingValue})`.mapWith(Number),
		})
		.from(schema.metadata)
		.where(and(titledWithFiles, buildContentRatingPolicyFilter(policy)));

	return { min: row?.minRating ?? 0, max: row?.maxRating ?? 0 };
}

async function readResolutions(): Promise<CatalogFilterOption[]> {
	const rows = await databaseFactory
		.getClient()
		.select({
			value: resolutionBucket,
			count: sql<number>`count(distinct ${schema.mediaFiles.metadataId})`.mapWith(Number),
		})
		.from(schema.mediaFileVideoStreams)
		.innerJoin(schema.mediaFiles, eq(schema.mediaFiles.id, schema.mediaFileVideoStreams.mediaFileId))
		.groupBy(resolutionBucket);

	return titleOptions(rows);
}

async function readHdr(): Promise<CatalogFilterOption[]> {
	const client = databaseFactory.getClient();
	const [streamRows, [sdrRow]] = await Promise.all([
		client
			.select({
				hdr10: sql<number>`count(distinct case when ${hdr10} then ${schema.mediaFiles.metadataId} end)`.mapWith(Number),
				hlg: sql<number>`count(distinct case when ${hlg} then ${schema.mediaFiles.metadataId} end)`.mapWith(Number),
				dolbyVision: sql<number>`count(distinct case when ${dolbyVision} then ${schema.mediaFiles.metadataId} end)`.mapWith(Number),
			})
			.from(schema.mediaFileVideoStreams)
			.innerJoin(schema.mediaFiles, eq(schema.mediaFiles.id, schema.mediaFileVideoStreams.mediaFileId)),
		client
			.select({ count: sql<number>`count(distinct ${schema.mediaFiles.metadataId})`.mapWith(Number) })
			.from(schema.mediaFiles)
			.where(
				sql`not exists (select 1 from ${schema.mediaFileVideoStreams} where ${schema.mediaFileVideoStreams.mediaFileId} = ${schema.mediaFiles.id} and (${anyHdr}))`,
			),
	]);

	return titleOptions([
		{ value: "sdr", label: "SDR", count: sdrRow?.count ?? 0 },
		{ value: "hdr10", label: "HDR10", count: streamRows[0]?.hdr10 ?? 0 },
		{ value: "hlg", label: "HLG", count: streamRows[0]?.hlg ?? 0 },
		{ value: "dolby_vision", label: "Dolby Vision", count: streamRows[0]?.dolbyVision ?? 0 },
	]);
}

/** Work between hand-backs across the filter-option queries (the retention prune's slice). */
const FILTER_OPTIONS_SLICE_MS = 2;

/**
 * Reads every catalog filter value with one grouped query per source, never one query per row.
 * SQLite runs each query to completion on the calling thread, so the queries run one after
 * another with the loop handed back between them: a request waits for the slowest query
 * (about 30 ms on 50,000 titles), not for all ten.
 */
export async function readCatalogFilterValues(): Promise<FilterValues> {
	const yieldLoop = createLoopYielder(FILTER_OPTIONS_SLICE_MS);
	const genres = await readGenres();
	await yieldLoop();
	const libraries = await readLibraries();
	await yieldLoop();
	const metadataValues = await readMetadataFilterValues();
	await yieldLoop();
	const resolutions = await readResolutions();
	await yieldLoop();
	const hdr = await readHdr();
	await yieldLoop();
	const videoCodecs = await streamValues(schema.mediaFileVideoStreams, schema.mediaFileVideoStreams.codecName);
	await yieldLoop();
	const audioCodecs = await streamValues(schema.mediaFileAudioStreams, schema.mediaFileAudioStreams.codecName);
	await yieldLoop();
	const audioLanguages = await streamValues(schema.mediaFileAudioStreams, schema.mediaFileAudioStreams.language);
	await yieldLoop();
	const subtitleLanguages = await streamValues(schema.subtitles, schema.subtitles.language);

	return {
		genres,
		libraries,
		...metadataValues,
		resolutions,
		hdr,
		videoCodecs,
		audioCodecs,
		audioLanguages,
		subtitleLanguages,
	};
}
