import { FACET_NAMES, type FacetBucket, type FacetName, type FacetResult, type FacetResults } from "@reelvault/sdk/common";
import { and, eq, isNotNull, ne, type SQL, sql } from "drizzle-orm";
import type { SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { combineFilters } from "@/integrations/drizzle-orm/query/parsing/filtering.parser";
import { buildWhereConditions } from "@/integrations/drizzle-orm/query/parsing/query.parser";
import {
	buildContentRatingPolicyFilter,
	buildUserRatingFilter,
	buildWatchedStatusFilter,
	metadataQueryMap,
	type MetadataRepositoryFilters,
} from "@/repositories/catalog/metadata-filters.utils";
import { resolutionBucketExpression } from "@/repositories/media/filters.utils";
import { createLoopYielder } from "@/utils/async/event-loop.utils";
import { coerceBoolean } from "@/utils/types/type.utils";

import { applyGenreMode } from "./queries.reader";
import { metadataReleaseYear } from "./release-year.utils";

/** Facets the metadata catalog can count. The first six are the defaults of `GET /v1/metadata/facets`. */
export const METADATA_FACET_NAMES = FACET_NAMES;

export type MetadataFacetName = FacetName;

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

/** The filters a facet counts over: every filter except its own selection. */
function remainingFilters(filters: MetadataRepositoryFilters, name: MetadataFacetName): MetadataRepositoryFilters {
	const remaining: MetadataRepositoryFilters = { ...filters };
	for (const key of FACET_OWN_FILTERS[name]) {
		Reflect.deleteProperty(remaining, key);
	}

	return remaining;
}

function whereForFacet(filters: MetadataRepositoryFilters, name: MetadataFacetName, streamJoin = false): SQL | undefined {
	const remaining = remainingFilters(filters, name);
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

/** Title buckets reached through a junction from a named target table; `count` decides distinct titles vs junction rows. */
async function relationFacet({
	junction,
	junctionTarget,
	junctionMetadata,
	target,
	where,
	count,
}: {
	junction: SQLiteTable;
	junctionTarget: SQLiteColumn;
	junctionMetadata: SQLiteColumn;
	target: SQLiteTable & { id: SQLiteColumn; name: SQLiteColumn };
	where: SQL | undefined;
	count: SQL<number>;
}): Promise<FacetResult> {
	const rows = await databaseFactory
		.getClient()
		.select({
			value: sql<string>`${target.id}`,
			label: sql<string>`${target.name}`,
			count,
		})
		.from(target)
		.innerJoin(junction, eq(junctionTarget, target.id))
		.innerJoin(schema.metadata, eq(schema.metadata.id, junctionMetadata))
		.where(where)
		.groupBy(target.id, target.name);

	return toFacetResult(rows);
}

async function genreFacet(where: SQL | undefined): Promise<FacetResult> {
	if (where === undefined) {
		// No title predicate: every metadata_genres row references an existing
		// title (foreign keys are on and both sides cascade), so the metadata
		// join drops nothing and only adds a scan — the same shortcut the
		// stream facets take below. Aggregate the junction alone, then
		// resolve each genre's name; the junction PK makes count(*) the
		// distinct-title count per genre.
		const client = databaseFactory.getClient();
		const aggregated = client
			.select({ genreId: schema.metadataGenres.genreId, count: sql<number>`count(*)`.mapWith(Number).as("count") })
			.from(schema.metadataGenres)
			.groupBy(schema.metadataGenres.genreId)
			.as("genre_title_counts");
		const rows = await client
			.select({ value: sql<string>`${schema.genres.id}`, label: sql<string>`${schema.genres.name}`, count: aggregated.count })
			.from(schema.genres)
			.innerJoin(aggregated, eq(aggregated.genreId, schema.genres.id));

		return toFacetResult(rows);
	}

	return await relationFacet({
		junction: schema.metadataGenres,
		junctionTarget: schema.metadataGenres.genreId,
		junctionMetadata: schema.metadataGenres.metadataId,
		target: schema.genres,
		where,
		// The junction PK is (metadata_id, genre_id) and both joins key on PKs, so a
		// title appears at most once per genre: count(*) equals count(distinct …).
		count: sql<number>`count(*)`.mapWith(Number),
	});
}

async function libraryFacet(where: SQL | undefined): Promise<FacetResult> {
	if (where === undefined) {
		// No title predicate: every media_files row references an existing
		// title (foreign_keys is on), so the metadata join drops nothing and
		// only adds a scan — the same shortcut the stream facets take below.
		// Deduping (library_id, metadata_id) pairs first lets the outer group
		// count rows instead of paying for count(distinct …) over every file.
		const client = databaseFactory.getClient();
		const deduped = client
			.selectDistinct({ libraryId: schema.mediaFiles.libraryId, metadataId: schema.mediaFiles.metadataId })
			.from(schema.mediaFiles)
			.as("library_title_values");
		const aggregated = client
			.select({ libraryId: deduped.libraryId, count: sql<number>`count(*)`.mapWith(Number).as("count") })
			.from(deduped)
			.groupBy(deduped.libraryId)
			.as("library_title_counts");
		const rows = await client
			.select({
				value: sql<string>`${schema.libraries.id}`,
				label: sql<string>`${schema.libraries.name}`,
				count: aggregated.count,
			})
			.from(schema.libraries)
			.innerJoin(aggregated, eq(aggregated.libraryId, schema.libraries.id));

		return toFacetResult(rows);
	}

	return await relationFacet({
		junction: schema.mediaFiles,
		junctionTarget: schema.mediaFiles.libraryId,
		junctionMetadata: schema.mediaFiles.metadataId,
		target: schema.libraries,
		where,
		// A title can have many files in one library, so titles stay distinct here.
		count: sql<number>`count(distinct ${schema.metadata.id})`.mapWith(Number),
	});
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
		// Deduping (metadata_id, value) pairs first lets the outer group count
		// rows instead of paying for count(distinct …) over every stream row.
		const deduped = client
			.selectDistinct({ metadataId: schema.mediaFiles.metadataId, value: sql<string>`${value}`.as("value") })
			.from(table)
			.innerJoin(schema.mediaFiles, eq(schema.mediaFiles.id, table.mediaFileId))
			.where(and(...conditions))
			.as("stream_title_values");
		const rows = await client
			.select({ value: deduped.value, count: sql<number>`count(*)`.mapWith(Number) })
			.from(deduped)
			.groupBy(deduped.value);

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

type MetadataOnlyFacetName = Exclude<MetadataFacetName, "genre" | "library" | "resolution" | "subtitleLanguage" | "audioLanguage">;

const METADATA_ONLY_FACETS: ReadonlySet<string> = new Set(["decade", "year", "watched", "rating", "hasPoster", "type", "status"]);

function isMetadataOnlyFacet(name: MetadataFacetName): name is MetadataOnlyFacetName {
	return METADATA_ONLY_FACETS.has(name);
}

/** Recursively sorts plain-object keys so equal filter sets get the same signature. */
function signatureValue(value: unknown): unknown {
	if (Array.isArray(value)) return value.map((item) => signatureValue(item));
	if (value instanceof Date) return `date:${value.toISOString()}`;
	if (value instanceof Set) return [...value].map((item) => String(item)).toSorted();
	if (value !== null && typeof value === "object") {
		return Object.fromEntries(
			Object.entries(value)
				.filter(([, item]) => item !== undefined)
				.toSorted(([left], [right]) => left.localeCompare(right))
				.map(([key, item]) => [key, signatureValue(item)]),
		);
	}

	return value;
}

function filterSignature(remaining: MetadataRepositoryFilters): string {
	return JSON.stringify(signatureValue(remaining));
}

/** Watched condition probes for one profile; undefined for no profile or an unbuildable probe. */
function watchedConditions(profileId: string | undefined): Record<string, SQL> | undefined {
	if (!profileId) return undefined;
	const watched = buildWatchedStatusFilter({ profileId, status: "watched" });
	const inProgress = buildWatchedStatusFilter({ profileId, status: "in_progress" });
	const unwatched = buildWatchedStatusFilter({ profileId, status: "unwatched" });
	if (!(watched && inProgress && unwatched)) return undefined;

	return { watched, in_progress: inProgress, unwatched };
}

/** The viewer's own rating probes; undefined for no profile or an unbuildable probe. */
function ratingConditions(profileId: string | undefined): Record<string, SQL> | undefined {
	if (!profileId) return undefined;
	const liked = buildUserRatingFilter({ profileId, status: "liked" });
	const disliked = buildUserRatingFilter({ profileId, status: "disliked" });
	const unrated = buildUserRatingFilter({ profileId, status: "unrated" });
	if (!(liked && disliked && unrated)) return undefined;

	return { liked, disliked, unrated };
}

/** One conditional-sum column, or a literal zero when its facet is not in this pass. */
function conditionalSum(condition: SQL | undefined): SQL<number> {
	if (condition === undefined) return sql<number>`0`.mapWith(Number);

	return sql<number>`coalesce(sum(case when ${condition} then 1 else 0 end), 0)`.mapWith(Number);
}

function addCount(counts: Map<string, number>, value: string | number | null, count: number): void {
	if (value === null || String(value).length === 0) return;
	const key = String(value);
	counts.set(key, (counts.get(key) ?? 0) + count);
}

function countedRows(counts: Map<string, number>): FacetRow[] {
	return [...counts].map(([value, count]) => ({ value, count }));
}

interface MetadataFacetGroupRow {
	year: number | null;
	type: string;
	status: string | null;
	hasPoster: boolean;
	count: number;
	watched: number;
	inProgress: number;
	unwatched: number;
	liked: number;
	disliked: number;
	unrated: number;
}

/** Marginalizes the grouped rows into one count map per dimension plus the conditional bucket sums. */
function marginalizeFacetRows(rows: readonly MetadataFacetGroupRow[]) {
	const yearCounts = new Map<string, number>();
	const decadeCounts = new Map<string, number>();
	const typeCounts = new Map<string, number>();
	const statusCounts = new Map<string, number>();
	const posterCounts = new Map<string, number>();
	const watchedCounts: Record<string, number> = { watched: 0, in_progress: 0, unwatched: 0 };
	const ratingCounts: Record<string, number> = { liked: 0, disliked: 0, unrated: 0 };
	for (const row of rows) {
		addCount(yearCounts, row.year, row.count);
		if (row.year !== null) addCount(decadeCounts, Math.trunc(row.year / 10) * 10, row.count);
		addCount(typeCounts, row.type, row.count);
		addCount(statusCounts, row.status, row.count);
		addCount(posterCounts, coerceBoolean(row.hasPoster) ? "true" : "false", row.count);
		watchedCounts.watched = (watchedCounts.watched ?? 0) + row.watched;
		watchedCounts.in_progress = (watchedCounts.in_progress ?? 0) + row.inProgress;
		watchedCounts.unwatched = (watchedCounts.unwatched ?? 0) + row.unwatched;
		ratingCounts.liked = (ratingCounts.liked ?? 0) + row.liked;
		ratingCounts.disliked = (ratingCounts.disliked ?? 0) + row.disliked;
		ratingCounts.unrated = (ratingCounts.unrated ?? 0) + row.unrated;
	}

	return { yearCounts, decadeCounts, typeCounts, statusCounts, posterCounts, watchedCounts, ratingCounts };
}

/**
 * One grouped pass for every metadata-only facet sharing a filter set: rows are
 * grouped by year, type, status and poster flag with conditional sums for the
 * watched and rating buckets, then marginalized in memory. `count(*)` per title
 * row is additive across groups, so the marginalized buckets are exactly the
 * per-facet grouped counts. Decade is the year bucket truncated to ten, which
 * is the same integer division the SQL expression performs.
 */
async function fusedMetadataFacets(
	facets: readonly MetadataOnlyFacetName[],
	where: SQL | undefined,
	viewerProfileId: string | undefined,
): Promise<Partial<Record<MetadataOnlyFacetName, FacetResult>>> {
	const watched = watchedConditions(viewerProfileId);
	const rating = ratingConditions(viewerProfileId);
	const rows = (await databaseFactory
		.getClient()
		.select({
			year: sql<number | null>`${metadataReleaseYear}`.mapWith(Number),
			type: schema.metadata.type,
			status: schema.metadata.status,
			hasPoster: schema.metadata.hasPoster,
			count: sql<number>`count(*)`.mapWith(Number),
			watched: conditionalSum(watched?.watched),
			inProgress: conditionalSum(watched?.in_progress),
			unwatched: conditionalSum(watched?.unwatched),
			liked: conditionalSum(rating?.liked),
			disliked: conditionalSum(rating?.disliked),
			unrated: conditionalSum(rating?.unrated),
		})
		.from(schema.metadata)
		.where(where)
		.groupBy(metadataReleaseYear, schema.metadata.type, schema.metadata.status, schema.metadata.hasPoster)) as MetadataFacetGroupRow[];

	const { yearCounts, decadeCounts, typeCounts, statusCounts, posterCounts, watchedCounts, ratingCounts } = marginalizeFacetRows(rows);
	const wanted = new Set<string>(facets);

	const results: Partial<Record<MetadataOnlyFacetName, FacetResult>> = {};
	if (wanted.has("decade")) results.decade = toFacetResult(countedRows(decadeCounts));
	if (wanted.has("year")) results.year = toFacetResult(countedRows(yearCounts));
	if (wanted.has("watched")) {
		if (watched) results.watched = toFacetResult(Object.entries(watchedCounts).map(([value, count]) => ({ value, count })));
		else results.watched = {};
	}
	if (wanted.has("rating")) {
		if (rating) results.rating = toFacetResult(Object.entries(ratingCounts).map(([value, count]) => ({ value, count })));
		else results.rating = {};
	}
	if (wanted.has("hasPoster")) results.hasPoster = toFacetResult(countedRows(posterCounts));
	if (wanted.has("type")) results.type = toFacetResult(countedRows(typeCounts));
	if (wanted.has("status")) results.status = toFacetResult(countedRows(statusCounts));

	return results;
}

/** Junction and stream facets keep their own grouped query; the metadata-only ones fuse above. */
async function readFacet(
	name: Exclude<MetadataFacetName, MetadataOnlyFacetName>,
	filters: MetadataRepositoryFilters,
): Promise<FacetResult> {
	const streamJoin = name === "resolution" || name === "subtitleLanguage" || name === "audioLanguage";
	const where = whereForFacet(filters, name, streamJoin);

	switch (name) {
		case "genre":
			return await genreFacet(where);
		case "library":
			return await libraryFacet(where);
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
	}
}

/** Work between hand-backs across facet jobs (the retention prune's slice): a slow job yields after itself, fast jobs accumulate to the slice. */
const FACET_SLICE_MS = 2;

/**
 * Metadata-only facets sharing one effective filter set ride a single grouped
 * pass; facets whose own-filter removal leaves a different set keep their own
 * pass, and junction/stream facets keep one grouped query each. Profile-scoped
 * states (watched, rating, last-watched in the shared filters) always use the
 * viewer profile, and without one those facets are empty.
 */
export async function readMetadataFacets(
	filters: MetadataRepositoryFilters,
	facets: readonly MetadataFacetName[],
	viewerProfileId?: string,
): Promise<FacetResults> {
	const unique = [...new Set(facets)];
	const results = new Map<string, FacetResult>();
	const groups = new Map<string, { facets: MetadataOnlyFacetName[]; where: SQL | undefined }>();
	for (const name of unique) {
		if (!isMetadataOnlyFacet(name)) continue;
		if ((name === "watched" || name === "rating") && !viewerProfileId) {
			results.set(name, {});
			continue;
		}
		const signature = filterSignature(remainingFilters(filters, name));
		const group = groups.get(signature);
		if (group) group.facets.push(name);
		else groups.set(signature, { facets: [name], where: whereForFacet(filters, name) });
	}

	// Each job is one synchronous SQLite scan of 10–30 ms on 50,000 titles. They run one after another
	// with the loop handed back between them, so a request waits for one scan, not for all of them.
	type FacetEntries = ReadonlyArray<readonly [string, FacetResult]>;
	const jobs: Array<() => Promise<FacetEntries>> = [
		...[...groups.values()].map((group) => async (): Promise<FacetEntries> => {
			const fused = await fusedMetadataFacets(group.facets, group.where, viewerProfileId);

			return group.facets.flatMap((name) => {
				const result = fused[name];
				return result === undefined ? [] : [[name, result] as const];
			});
		}),
		...unique
			.filter((name): name is Exclude<MetadataFacetName, MetadataOnlyFacetName> => !isMetadataOnlyFacet(name))
			.map((name) => async (): Promise<FacetEntries> => [[name, await readFacet(name, filters)] as const]),
	];
	const yieldLoop = createLoopYielder(FACET_SLICE_MS);
	for (const job of jobs) {
		for (const [name, result] of await job()) results.set(name, result);
		await yieldLoop();
	}

	return Object.fromEntries(unique.map((name) => [name, results.get(name) ?? {}]));
}
