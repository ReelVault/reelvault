import type { FacetBucket, FacetResult, FacetResults } from "@reelvault/sdk/common";
import { and, eq, isNotNull, ne, type SQL, sql } from "drizzle-orm";
import type { SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { combineFilters } from "@/integrations/drizzle-orm/query/parsing/filtering.parser";
import { buildWhereConditions } from "@/integrations/drizzle-orm/query/parsing/query.parser";
import { resolutionBucketExpression } from "@/repositories/media-files/filters.utils";
import {
	buildContentRatingPolicyFilter,
	buildUserRatingFilter,
	buildWatchedStatusFilter,
	type MetadataRepositoryFilters,
	metadataQueryMap,
} from "@/repositories/metadata-filters.utils";
import { coerceBoolean } from "@/utils/type.utils";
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

function whereForFacet(filters: MetadataRepositoryFilters, name: MetadataFacetName, streamJoin = false): SQL | undefined {
	const remaining: MetadataRepositoryFilters = { ...filters };
	for (const key of FACET_OWN_FILTERS[name]) {
		Reflect.deleteProperty(remaining, key);
	}
	// A stream facet reaches metadata through media_files, so "has a file" is
	// already guaranteed by the join. Dropping the denormalized presence flag
	// lets the query start from the stream index instead of walking metadata.
	if (streamJoin) {
		if (coerceBoolean(remaining.hasMediaFiles)) Reflect.deleteProperty(remaining, "hasMediaFiles");
		if (coerceBoolean(remaining.available)) Reflect.deleteProperty(remaining, "available");
	}

	const publicWhere = buildWhereConditions(applyGenreMode(remaining), metadataQueryMap.filters);
	const ratingWhere = remaining.contentRatingPolicy ? buildContentRatingPolicyFilter(remaining.contentRatingPolicy) : undefined;
	return combineFilters([publicWhere, ratingWhere]);
}

// Same ISO-year probe the global filter options use, so decade/year buckets agree with them.
const releaseYear = sql`case when ${schema.metadata.releaseDate} glob '[0-9][0-9][0-9][0-9]-*' then cast(substr(${schema.metadata.releaseDate}, 1, 4) as integer) end`;
const decadeOfRelease = sql`${releaseYear} / 10 * 10`;

/** Distinct-title buckets reached through a junction from a named target table. */
async function relationFacet({
	junction,
	junctionTarget,
	junctionMetadata,
	target,
	where,
}: {
	junction: SQLiteTable;
	junctionTarget: SQLiteColumn;
	junctionMetadata: SQLiteColumn;
	target: SQLiteTable & { id: SQLiteColumn; name: SQLiteColumn };
	where: SQL | undefined;
}): Promise<FacetResult> {
	const rows = await databaseFactory
		.getClient()
		.select({
			value: sql<string>`${target.id}`,
			label: sql<string>`${target.name}`,
			count: sql<number>`count(distinct ${schema.metadata.id})`.mapWith(Number),
		})
		.from(target)
		.innerJoin(junction, eq(junctionTarget, target.id))
		.innerJoin(schema.metadata, eq(schema.metadata.id, junctionMetadata))
		.where(where)
		.groupBy(target.id, target.name);

	return toFacetResult(rows);
}

async function genreFacet(where: SQL | undefined): Promise<FacetResult> {
	return await relationFacet({
		junction: schema.metadataGenres,
		junctionTarget: schema.metadataGenres.genreId,
		junctionMetadata: schema.metadataGenres.metadataId,
		target: schema.genres,
		where,
	});
}

async function libraryFacet(where: SQL | undefined): Promise<FacetResult> {
	return await relationFacet({
		junction: schema.mediaFiles,
		junctionTarget: schema.mediaFiles.libraryId,
		junctionMetadata: schema.mediaFiles.metadataId,
		target: schema.libraries,
		where,
	});
}

async function expressionFacet(expression: SQL, where: SQL | undefined): Promise<FacetResult> {
	const rows = await databaseFactory
		.getClient()
		.select({ value: sql<string>`${expression}`, count: sql<number>`count(*)`.mapWith(Number) })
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
	const conditions: Array<SQL | undefined> = [];
	if (nonEmptyColumn) conditions.push(isNotNull(nonEmptyColumn), ne(nonEmptyColumn, ""));

	const client = databaseFactory.getClient();
	if (where === undefined) {
		// No title predicate: media_files.metadata_id is the same unique title
		// id and every row has a file, so the metadata join only adds a scan.
		const rows = await client
			.select({ value, count: sql<number>`count(distinct ${schema.mediaFiles.metadataId})`.mapWith(Number) })
			.from(table)
			.innerJoin(schema.mediaFiles, eq(schema.mediaFiles.id, table.mediaFileId))
			.where(and(...conditions))
			.groupBy(value);

		return toFacetResult(rows);
	}

	const rows = await client
		.select({ value, count: sql<number>`count(distinct ${schema.metadata.id})`.mapWith(Number) })
		.from(table)
		.innerJoin(schema.mediaFiles, eq(schema.mediaFiles.id, table.mediaFileId))
		.innerJoin(schema.metadata, eq(schema.metadata.id, schema.mediaFiles.metadataId))
		.where(and(where, ...conditions))
		.groupBy(value);

	return toFacetResult(rows);
}

async function typeFacet(where: SQL | undefined): Promise<FacetResult> {
	const rows = await databaseFactory
		.getClient()
		.select({ value: schema.metadata.type, count: sql<number>`count(*)`.mapWith(Number) })
		.from(schema.metadata)
		.where(where)
		.groupBy(schema.metadata.type);

	return toFacetResult(rows);
}

async function statusFacet(where: SQL | undefined): Promise<FacetResult> {
	const rows = await databaseFactory
		.getClient()
		.select({ value: schema.metadata.status, count: sql<number>`count(*)`.mapWith(Number) })
		.from(schema.metadata)
		.where(and(where, sql`${schema.metadata.status} is not null`, sql`${schema.metadata.status} <> ''`))
		.groupBy(schema.metadata.status);

	return toFacetResult(rows);
}

/** One row of conditional sums over the filtered titles, one bucket per condition. */
async function conditionalFacet(where: SQL | undefined, conditions: Record<string, SQL>): Promise<FacetResult> {
	const selection = Object.fromEntries(
		Object.entries(conditions).map(([value, condition]) => [
			value,
			sql<number>`coalesce(sum(case when ${condition} then 1 else 0 end), 0)`.mapWith(Number),
		]),
	);
	const [row] = await databaseFactory.getClient().select(selection).from(schema.metadata).where(where);

	return toFacetResult(Object.keys(conditions).map((value) => ({ value, count: row?.[value] ?? 0 })));
}

async function hasPosterFacet(where: SQL | undefined): Promise<FacetResult> {
	return await conditionalFacet(where, {
		true: sql`${schema.metadata.hasPoster}`,
		false: sql`not ${schema.metadata.hasPoster}`,
	});
}

/** Watched counts are conditional probes over the filtered titles, never over other profiles. */
async function watchedFacet(where: SQL | undefined, profileId: string): Promise<FacetResult> {
	const watched = buildWatchedStatusFilter({ profileId, status: "watched" });
	const inProgress = buildWatchedStatusFilter({ profileId, status: "in_progress" });
	const unwatched = buildWatchedStatusFilter({ profileId, status: "unwatched" });
	if (!(watched && inProgress && unwatched)) return {};

	return await conditionalFacet(where, { watched, in_progress: inProgress, unwatched });
}

/** Rating buckets are the viewer's own likes/dislikes, counted over the filtered titles. */
async function ratingFacet(where: SQL | undefined, profileId: string): Promise<FacetResult> {
	const liked = buildUserRatingFilter({ profileId, status: "liked" });
	const disliked = buildUserRatingFilter({ profileId, status: "disliked" });
	const unrated = buildUserRatingFilter({ profileId, status: "unrated" });
	if (!(liked && disliked && unrated)) return {};

	return await conditionalFacet(where, { liked, disliked, unrated });
}

async function readFacet(
	name: MetadataFacetName,
	filters: MetadataRepositoryFilters,
	viewerProfileId: string | undefined,
): Promise<FacetResult> {
	const streamJoin = name === "resolution" || name === "subtitleLanguage" || name === "audioLanguage";
	const where = whereForFacet(filters, name, streamJoin);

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
