import type { FacetBucket, FacetResult, FacetResults } from "@reelvault/sdk/common";
import { and, eq, isNotNull, ne, type SQL, sql } from "drizzle-orm";
import type { SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { buildWhereConditions } from "@/integrations/drizzle-orm/query/parsing/query.parser";
import { resolutionBucketExpression } from "@/repositories/media-files/filters.utils";
import {
	buildUserRatingFilter,
	buildWatchedStatusFilter,
	type MetadataRepositoryFilters,
	metadataQueryMap,
} from "@/repositories/metadata-filters.utils";
import { applyGenreMode } from "./queries.reader";

/** Facets the metadata catalog can count. The first six are the defaults of `GET /v1/metadata/facets`. */
export const METADATA_FACET_NAMES = [
	"genre",
	"decade",
	"library",
	"watched",
	"rating",
	"hasPoster",
	"year",
	"type",
	"status",
	"resolution",
	"subtitleLanguage",
	"audioLanguage",
] as const;

export type MetadataFacetName = (typeof METADATA_FACET_NAMES)[number];

/** Filters a facet must drop so its own selection cannot zero the other buckets. */
const FACET_OWN_FILTERS: Record<MetadataFacetName, ReadonlyArray<keyof MetadataRepositoryFilters>> = {
	genre: ["genreIds", "genreMode", "excludeGenreIds"],
	decade: ["decade"],
	library: ["libraryIds"],
	watched: ["watchedStatus"],
	// `rating` buckets profile likes/dislikes; numeric rating bounds are rating filters too.
	rating: ["userRating", "ratingFrom", "ratingTo"],
	hasPoster: ["hasPoster"],
	year: ["yearFrom", "yearTo"],
	type: ["type"],
	status: ["status", "statuses"],
	// A stream facet drops its own selection so the other buckets stay countable.
	resolution: ["resolution"],
	subtitleLanguage: ["subtitleLanguage"],
	audioLanguage: ["audioLanguage"],
};

interface FacetRow {
	value: string | number | null;
	count: number;
	label?: string | null | undefined;
}

function bucket(value: string, count: number, label?: string): FacetBucket {
	return { value, ...(label === undefined ? {} : { label }), count, exhaustive: true };
}

function toFacetResult(rows: readonly FacetRow[]): FacetResult {
	const result: FacetResult = {};
	const sorted = rows.toSorted((left, right) => right.count - left.count || String(left.value).localeCompare(String(right.value)));
	for (const row of sorted) {
		if (row.value === null || String(row.value).length === 0 || row.count <= 0) continue;
		const value = String(row.value);
		result[value] = bucket(value, row.count, row.label ?? undefined);
	}

	return result;
}

function whereForFacet(filters: MetadataRepositoryFilters, name: MetadataFacetName): SQL | undefined {
	const remaining: MetadataRepositoryFilters = { ...filters };
	for (const key of FACET_OWN_FILTERS[name]) {
		Reflect.deleteProperty(remaining, key);
	}

	return buildWhereConditions(applyGenreMode(remaining), metadataQueryMap.filters);
}

// Same ISO-year probe the global filter options use, so decade/year buckets agree with them.
const releaseYear = sql`case when ${schema.metadata.releaseDate} glob '[0-9][0-9][0-9][0-9]-*' then cast(substr(${schema.metadata.releaseDate}, 1, 4) as integer) end`;
const decadeOfRelease = sql`${releaseYear} / 10 * 10`;

async function genreFacet(where: SQL | undefined): Promise<FacetResult> {
	const rows = await databaseFactory
		.getClient()
		.select({
			value: schema.genres.id,
			label: schema.genres.name,
			count: sql<number>`count(distinct ${schema.metadata.id})`,
		})
		.from(schema.genres)
		.innerJoin(schema.metadataGenres, eq(schema.metadataGenres.genreId, schema.genres.id))
		.innerJoin(schema.metadata, eq(schema.metadata.id, schema.metadataGenres.metadataId))
		.where(where)
		.groupBy(schema.genres.id, schema.genres.name);

	return toFacetResult(rows);
}

async function libraryFacet(where: SQL | undefined): Promise<FacetResult> {
	const rows = await databaseFactory
		.getClient()
		.select({
			value: schema.libraries.id,
			label: schema.libraries.name,
			count: sql<number>`count(distinct ${schema.metadata.id})`,
		})
		.from(schema.libraries)
		.innerJoin(schema.mediaFiles, eq(schema.mediaFiles.libraryId, schema.libraries.id))
		.innerJoin(schema.metadata, eq(schema.metadata.id, schema.mediaFiles.metadataId))
		.where(where)
		.groupBy(schema.libraries.id, schema.libraries.name);

	return toFacetResult(rows);
}

async function expressionFacet(expression: SQL, where: SQL | undefined): Promise<FacetResult> {
	const rows = await databaseFactory
		.getClient()
		.select({ value: sql<string>`${expression}`, count: sql<number>`count(*)` })
		.from(schema.metadata)
		.where(and(where, sql`${expression} is not null`))
		.groupBy(expression);

	return toFacetResult(rows);
}

type StreamTable = SQLiteTable & { mediaFileId: SQLiteColumn };

/**
 * Distinct-title counts over a per-file stream table. Each bucket is counted once
 * per title, so a title with several files in one bucket does not inflate it.
 */
async function streamFacet(
	table: StreamTable,
	value: SQL<string>,
	where: SQL | undefined,
	nonEmptyColumn?: SQLiteColumn,
): Promise<FacetResult> {
	const conditions = [where];
	if (nonEmptyColumn) conditions.push(isNotNull(nonEmptyColumn), ne(nonEmptyColumn, ""));

	const rows = await databaseFactory
		.getClient()
		.select({ value, count: sql<number>`count(distinct ${schema.metadata.id})` })
		.from(table)
		.innerJoin(schema.mediaFiles, eq(schema.mediaFiles.id, table.mediaFileId))
		.innerJoin(schema.metadata, eq(schema.metadata.id, schema.mediaFiles.metadataId))
		.where(and(...conditions))
		.groupBy(value);

	return toFacetResult(rows);
}

async function typeFacet(where: SQL | undefined): Promise<FacetResult> {
	const rows = await databaseFactory
		.getClient()
		.select({ value: schema.metadata.type, count: sql<number>`count(*)` })
		.from(schema.metadata)
		.where(where)
		.groupBy(schema.metadata.type);

	return toFacetResult(rows);
}

async function statusFacet(where: SQL | undefined): Promise<FacetResult> {
	const rows = await databaseFactory
		.getClient()
		.select({ value: schema.metadata.status, count: sql<number>`count(*)` })
		.from(schema.metadata)
		.where(and(where, sql`${schema.metadata.status} is not null`, sql`${schema.metadata.status} <> ''`))
		.groupBy(schema.metadata.status);

	return toFacetResult(rows);
}

async function hasPosterFacet(where: SQL | undefined): Promise<FacetResult> {
	const [row] = await databaseFactory
		.getClient()
		.select({
			withPoster: sql<number>`coalesce(sum(case when ${schema.metadata.hasPoster} then 1 else 0 end), 0)`,
			withoutPoster: sql<number>`coalesce(sum(case when not ${schema.metadata.hasPoster} then 1 else 0 end), 0)`,
		})
		.from(schema.metadata)
		.where(where);

	return toFacetResult([
		{ value: "true", count: row?.withPoster ?? 0 },
		{ value: "false", count: row?.withoutPoster ?? 0 },
	]);
}

/** Watched counts are conditional probes over the filtered titles, never over other profiles. */
async function watchedFacet(where: SQL | undefined, profileId: string): Promise<FacetResult> {
	const watched = buildWatchedStatusFilter({ profileId, status: "watched" });
	const inProgress = buildWatchedStatusFilter({ profileId, status: "in_progress" });
	const unwatched = buildWatchedStatusFilter({ profileId, status: "unwatched" });
	if (!(watched && inProgress && unwatched)) return {};

	const [row] = await databaseFactory
		.getClient()
		.select({
			watched: sql<number>`coalesce(sum(case when ${watched} then 1 else 0 end), 0)`,
			inProgress: sql<number>`coalesce(sum(case when ${inProgress} then 1 else 0 end), 0)`,
			unwatched: sql<number>`coalesce(sum(case when ${unwatched} then 1 else 0 end), 0)`,
		})
		.from(schema.metadata)
		.where(where);

	return toFacetResult([
		{ value: "watched", count: row?.watched ?? 0 },
		{ value: "in_progress", count: row?.inProgress ?? 0 },
		{ value: "unwatched", count: row?.unwatched ?? 0 },
	]);
}

/** Rating buckets are the viewer's own likes/dislikes, counted over the filtered titles. */
async function ratingFacet(where: SQL | undefined, profileId: string): Promise<FacetResult> {
	const liked = buildUserRatingFilter({ profileId, status: "liked" });
	const disliked = buildUserRatingFilter({ profileId, status: "disliked" });
	const unrated = buildUserRatingFilter({ profileId, status: "unrated" });
	if (!(liked && disliked && unrated)) return {};

	const [row] = await databaseFactory
		.getClient()
		.select({
			liked: sql<number>`coalesce(sum(case when ${liked} then 1 else 0 end), 0)`,
			disliked: sql<number>`coalesce(sum(case when ${disliked} then 1 else 0 end), 0)`,
			unrated: sql<number>`coalesce(sum(case when ${unrated} then 1 else 0 end), 0)`,
		})
		.from(schema.metadata)
		.where(where);

	return toFacetResult([
		{ value: "liked", count: row?.liked ?? 0 },
		{ value: "disliked", count: row?.disliked ?? 0 },
		{ value: "unrated", count: row?.unrated ?? 0 },
	]);
}

async function readFacet(
	name: MetadataFacetName,
	filters: MetadataRepositoryFilters,
	viewerProfileId: string | undefined,
): Promise<FacetResult> {
	const where = whereForFacet(filters, name);

	switch (name) {
		case "genre":
			return await genreFacet(where);
		case "decade":
			return await expressionFacet(decadeOfRelease, where);
		case "year":
			return await expressionFacet(releaseYear, where);
		case "library":
			return await libraryFacet(where);
		case "watched":
			if (!viewerProfileId) return {};
			return await watchedFacet(where, viewerProfileId);
		case "rating":
			if (!viewerProfileId) return {};
			return await ratingFacet(where, viewerProfileId);
		case "hasPoster":
			return await hasPosterFacet(where);
		case "type":
			return await typeFacet(where);
		case "status":
			return await statusFacet(where);
		case "resolution":
			return await streamFacet(schema.mediaFileVideoStreams, resolutionBucketExpression(schema.mediaFileVideoStreams.height), where);
		case "subtitleLanguage":
			return await streamFacet(schema.subtitles, sql<string>`lower(${schema.subtitles.language})`, where, schema.subtitles.language);
		case "audioLanguage":
			return await streamFacet(
				schema.mediaFileAudioStreams,
				sql<string>`lower(${schema.mediaFileAudioStreams.language})`,
				where,
				schema.mediaFileAudioStreams.language,
			);
		default:
			return {};
	}
}

/**
 * One grouped query per facet, each over the same filters except its own. Profile-scoped
 * states (watched, rating, last-watched in the shared filters) always use the viewer profile.
 */
export async function readMetadataFacets(
	filters: MetadataRepositoryFilters,
	facets: readonly MetadataFacetName[],
	viewerProfileId?: string,
): Promise<FacetResults> {
	const entries = await Promise.all(
		[...new Set(facets)].map(
			async (name): Promise<readonly [string, FacetResult]> => [name, await readFacet(name, filters, viewerProfileId)],
		),
	);

	return Object.fromEntries(entries);
}
