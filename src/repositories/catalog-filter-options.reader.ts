import type { CatalogFilterLibraryOption, CatalogFilterOption, CatalogFilterOptions } from "@reelvault/sdk/common";
import { and, eq, isNotNull, ne, sql } from "drizzle-orm";
import type { SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { resolutionBucketExpression } from "@/repositories/media-files/filters.utils";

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
const releaseYear = sql`case when ${schema.metadata.releaseDate} glob '[0-9][0-9][0-9][0-9]-*' then cast(substr(${schema.metadata.releaseDate}, 1, 4) as integer) end`;
const decadeOfRelease = sql`${releaseYear} / 10 * 10`;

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

async function readYearAndRatingRange(): Promise<Pick<FilterValues, "years" | "ratings">> {
	const [row] = await databaseFactory
		.getClient()
		.select({
			minYear: sql<number>`coalesce(min(${releaseYear}), 0)`.mapWith(Number),
			maxYear: sql<number>`coalesce(max(${releaseYear}), 0)`.mapWith(Number),
			minRating: sql<number>`coalesce(min(${schema.metadata.ratingValue}), 0)`.mapWith(Number),
			maxRating: sql<number>`coalesce(max(${schema.metadata.ratingValue}), 0)`.mapWith(Number),
		})
		.from(schema.metadata)
		.where(titledWithFiles);

	return {
		years: { min: row?.minYear ?? 0, max: row?.maxYear ?? 0 },
		ratings: { min: row?.minRating ?? 0, max: row?.maxRating ?? 0 },
	};
}

async function readDecades(): Promise<number[]> {
	const rows = await databaseFactory
		.getClient()
		.select({ decade: sql<number>`${decadeOfRelease}`.mapWith(Number) })
		.from(schema.metadata)
		.where(and(titledWithFiles, sql`${releaseYear} is not null`))
		.groupBy(decadeOfRelease)
		.orderBy(decadeOfRelease);

	return rows.map((row) => row.decade);
}

async function readStatuses(): Promise<CatalogFilterOption[]> {
	const rows = await databaseFactory
		.getClient()
		.select({ value: schema.metadata.status, count: sql<number>`count(*)`.mapWith(Number) })
		.from(schema.metadata)
		.where(and(isNotNull(schema.metadata.status), ne(schema.metadata.status, ""), titledWithFiles))
		.groupBy(schema.metadata.status);

	return titleOptions(rows.map((row) => ({ value: row.value ?? "", count: row.count })));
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

/** Reads every catalog filter value with one grouped query per source, never one query per row. */
export async function readCatalogFilterValues(): Promise<FilterValues> {
	const [genres, libraries, range, decades, statuses, resolutions, hdr, videoCodecs, audioCodecs, audioLanguages, subtitleLanguages] =
		await Promise.all([
			readGenres(),
			readLibraries(),
			readYearAndRatingRange(),
			readDecades(),
			readStatuses(),
			readResolutions(),
			readHdr(),
			streamValues(schema.mediaFileVideoStreams, schema.mediaFileVideoStreams.codecName),
			streamValues(schema.mediaFileAudioStreams, schema.mediaFileAudioStreams.codecName),
			streamValues(schema.mediaFileAudioStreams, schema.mediaFileAudioStreams.language),
			streamValues(schema.subtitles, schema.subtitles.language),
		]);

	return {
		genres,
		libraries,
		...range,
		decades,
		resolutions,
		hdr,
		videoCodecs,
		audioCodecs,
		audioLanguages,
		subtitleLanguages,
		statuses,
	};
}
