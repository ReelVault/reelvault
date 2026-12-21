import { METADATA_RESOLUTION_VALUES, type MetadataFilters, type MetadataSorting } from "@reelvault/sdk/common";
import {
	and,
	asc,
	desc,
	eq,
	exists,
	gt,
	gte,
	inArray,
	isNotNull,
	isNull,
	lt,
	lte,
	notExists,
	notInArray,
	or,
	type SQL,
	sql,
	type SQLWrapper,
} from "drizzle-orm";
import type { SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import {
	anyOf,
	filterEquals,
	filterGte,
	filterInArray,
	filterLike,
	filterLte,
	filterM2M,
	parseCommaSeparated,
} from "@/integrations/drizzle-orm/query/parsing/filtering.parser";
import type { QueryMap } from "@/integrations/drizzle-orm/query/parsing/query.parser";
import { applySorting } from "@/integrations/drizzle-orm/query/parsing/sorting.parser";
import { resolutionBucketExpression } from "@/repositories/media/filters.utils";
import { unique } from "@/utils/array/array.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { ftsMatchQuery, trigramPhraseQuery } from "@/utils/media/media-match/fts-query.utils";
import { REVIEW_MATCH_SCORE } from "@/utils/media/media-match/score.matcher";
import { parseDateRangeBound } from "@/utils/time/time.utils";
import { coerceBoolean, isFiniteNumber } from "@/utils/types/type.utils";

type MetadataRelationFilter = "library" | "company" | "genre" | "keyword" | "collection" | "cast" | "crew" | "file";
const ASCII_LETTER_PATTERN = /^[A-Z]$/;

/**
 * Title match filter shared by list filtering, the global-search fallback and
 * exact identity lookups. `contains` matches substrings, `exact` compares
 * verbatim, and `contains-or-id` additionally matches the metadata id.
 */
export function titleMatchFilter(term: string, mode: "contains" | "exact" | "contains-or-id" = "contains"): SQL {
	const title = schema.metadata.title;
	const originalTitle = schema.metadata.originalTitle;

	if (mode === "exact") return anyOf(eq(title, term), eq(originalTitle, term));

	// Shared LIKE escaping: `%`/`_` in a search term match literally.
	if (mode === "contains-or-id") {
		return anyOf(filterLike(title, term), filterLike(originalTitle, term), filterLike(schema.metadata.id, term));
	}

	return anyOf(filterLike(title, term), filterLike(originalTitle, term));
}

/** Shortest term the trigram tokenizer can match: one character triple. */
const TITLE_TRIGRAM_MIN_TERM_LENGTH = 3;
const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** User-perceived characters: at least three graphemes means at least three codepoints for the trigram tokenizer. */
function characterCount(term: string) {
	let count = 0;
	for (const segment of graphemeSegmenter.segment(term)) {
		count += segment.segment.length === 0 ? 0 : 1;
	}

	return count;
}

function buildTitleSearchFilter(term: string): SQL {
	const searchTerm = term.trim();
	if (!searchTerm) return sql`1 = 0`;

	// Title search is FTS with a candidate cap, never `LIKE '%...%'` over the
	// whole table (docs/query-contract.md). The trigram index matches the term
	// as a literal substring — the semantics this filter always had — where the
	// token-prefix `q` filter cannot. Terms shorter than one trigram have no
	// index entry to match, so they keep the LIKE path as a deliberate,
	// documented exception. The id branch is exact, like `q`: ids are lookup
	// keys, not searchable text. The virtual table name stays literal here for
	// the same reason as in `buildQFilter`.
	if (characterCount(searchTerm) < TITLE_TRIGRAM_MIN_TERM_LENGTH) return titleMatchFilter(searchTerm, "contains-or-id");

	const trigramMatches = sql`${schema.metadata.id} IN (
		SELECT metadata_id FROM metadata_title_trigram WHERE metadata_title_trigram MATCH ${trigramPhraseQuery(searchTerm)}
	)`;

	return anyOf(trigramMatches, eq(schema.metadata.id, searchTerm));
}

/**
 * `q` for every resource that searches titles: the same FTS5 prefix matcher
 * global search uses, plus an exact id lookup. FTS5 virtual tables cannot be
 * expressed by drizzle-kit, so the virtual table name and its tokenized column
 * stay literal here; the real table's columns are interpolated from `schema`.
 * Callers scope the candidate set to their own rows; `undefined` means the
 * term has no usable token and the caller decides what an empty term means.
 */
export function buildQFilter(term: string): SQL | undefined {
	const searchTerm = term.trim();
	if (!searchTerm) return undefined;

	const matchQuery = ftsMatchQuery(searchTerm);
	if (!matchQuery) return undefined;

	const ftsMatches = sql`${schema.metadata.id} IN (
		SELECT metadata_id FROM metadata_fts WHERE metadata_fts MATCH ${matchQuery}
	)`;

	return anyOf(ftsMatches, eq(schema.metadata.id, searchTerm));
}

function buildDecadeFilter(decade: number): SQL | undefined {
	if (!isFiniteNumber(decade)) return undefined;

	return and(gte(schema.metadata.releaseDate, `${decade}-01-01`), lte(schema.metadata.releaseDate, `${decade + 9}-12-31`));
}

/**
 * One date bound from a list filter. A `YYYY-MM-DD` value spans the whole UTC
 * day, so `addedTo=2024-01-31` includes that day; a full timestamp stays exact
 * (see `parseDateRangeBound`). The shared parser reports an unparsable value as
 * an invalid `Date`, which is rejected here with the stable validation code
 * instead of silently dropping the filter.
 */
function parseTimestampBound(value: string, bound: "from" | "to", field: string): Date {
	const date = parseDateRangeBound(value, bound);
	if (Number.isNaN(date.getTime())) {
		throw new DomainError("validation", `Invalid date for ${field}`, { code: "validation.invalid_date", params: { field } });
	}

	return date;
}

function buildTimestampBound(column: SQLiteColumn, value: string, bound: "from" | "to", field: string): SQL {
	const date = parseTimestampBound(value, bound, field);

	return bound === "from" ? gte(column, date) : lte(column, date);
}

/** Indexed boolean flag maintained by the artwork writers, not an image-row probe. */
function buildHasPosterFilter(value: boolean | string): SQL {
	return filterEquals(schema.metadata.hasPoster, coerceBoolean(value));
}

/**
 * First-letter browse filter over the stored folded sort key. A–Z is the
 * half-open range `[letter, next)` on `metadata.sort_title_key` and "#" is
 * everything outside `a`–`z` (digits, symbols and unfolded scripts). The
 * writer folds accented forms to their base letter ("Łowca" → `lowca`), so
 * they browse under that letter and no longer under "#". A NULL key matches
 * no bucket: writers maintain the key on every title write and the boot
 * backfill fills pre-existing rows before HTTP serves, so NULL only occurs
 * for rows written outside those paths until repaired.
 */
function buildStartsWithFilter(value: string): SQL | undefined {
	const letter = value.trim().toUpperCase();
	if (letter === "#") {
		return or(lt(schema.metadata.sortTitleKey, "a"), gte(schema.metadata.sortTitleKey, "{"));
	}

	if (!ASCII_LETTER_PATTERN.test(letter)) return undefined;

	const lower = letter.toLowerCase();
	const next = String.fromCharCode(lower.charCodeAt(0) + 1);

	return and(gte(schema.metadata.sortTitleKey, lower), lt(schema.metadata.sortTitleKey, next));
}

function buildRelationFilter(relation: MetadataRelationFilter, ids: string[] | undefined): SQL | undefined {
	if (relation === "library" || relation === "file") {
		return filterM2M(
			schema.metadata.id,
			ids,
			schema.mediaFiles,
			schema.mediaFiles.metadataId,
			relation === "library" ? schema.mediaFiles.libraryId : schema.mediaFiles.id,
		);
	}

	const relationTables = {
		company: [schema.metadataCompanies, schema.metadataCompanies.companyId],
		genre: [schema.metadataGenres, schema.metadataGenres.genreId],
		keyword: [schema.metadataKeywords, schema.metadataKeywords.keywordId],
		collection: [schema.metadataCollections, schema.metadataCollections.collectionId],
		cast: [schema.metadataCast, schema.metadataCast.personId],
		crew: [schema.metadataCrew, schema.metadataCrew.personId],
	} as const;
	const [junctionTable, junctionField] = relationTables[relation];

	return filterM2M(schema.metadata.id, ids, junctionTable, junctionTable.metadataId, junctionField);
}

/**
 * `EXISTS` predicate for a metadata junction row: the metadata has at least one
 * row in `table` whose `field` is in `ids`. Shared by filters and recommendations.
 */
export function metadataRelationExists(
	table: SQLiteTable & { metadataId: SQLiteColumn },
	field: SQLiteColumn,
	ids: readonly string[],
	tx?: DatabaseTransaction,
): SQL {
	return exists(
		databaseFactory
			.getClient({ tx })
			.select({ one: sql`1` })
			.from(table)
			.where(and(eq(table.metadataId, schema.metadata.id), inArray(field, [...ids]))),
	);
}

function buildPersonFilter(ids: string[] | undefined): SQL | undefined {
	if (!ids || ids.length === 0) return undefined;

	return or(
		metadataRelationExists(schema.metadataCast, schema.metadataCast.personId, ids),
		metadataRelationExists(schema.metadataCrew, schema.metadataCrew.personId, ids),
	);
}

/**
 * `latest_media_created_at` is non-NULL exactly when the title has at least one
 * file, so neither `hasMediaFiles` nor `available` probes `media_files` per row.
 * The difference is in the service: `hasMediaFiles` is the legacy filter the
 * catalog forces to `true` for an unfiltered browse (so fileless titles are
 * hidden by default), while `available` is the explicit 1.4.0 filter and is
 * never defaulted — passing `available=false` asks for fileless titles.
 */
function buildHasMediaFilesFilter(hasMediaFiles: boolean | string): SQL {
	const enabled = coerceBoolean(hasMediaFiles);

	return enabled ? isNotNull(schema.metadata.latestMediaCreatedAt) : isNull(schema.metadata.latestMediaCreatedAt);
}

/** Any linked file at least `minutes` long (`min`) or at most `minutes` long (`max`). */
function buildDurationFilter(bound: "min" | "max", minutes: number): SQL | undefined {
	if (!isFiniteNumber(minutes) || minutes < 0) return undefined;

	const durationSeconds = Math.round(minutes * 60);
	const client = databaseFactory.getClient();
	const durationCondition =
		bound === "min" ? gte(schema.mediaFiles.duration, durationSeconds) : lte(schema.mediaFiles.duration, durationSeconds);

	return exists(
		client
			.select({ one: sql`1` })
			.from(schema.mediaFiles)
			.where(and(eq(schema.mediaFiles.metadataId, schema.metadata.id), durationCondition)),
	);
}

type MetadataStreamTable = SQLiteTable & { mediaFileId: SQLiteColumn };

/**
 * EXISTS over a title's files and one of their stream tables. The probe enters
 * through media_files.metadata_id and reaches the streams by media_file_id,
 * both indexed paths.
 */
function metadataStreamExists(table: MetadataStreamTable, condition: SQL): SQL {
	return exists(
		databaseFactory
			.getClient()
			.select({ one: sql`1` })
			.from(schema.mediaFiles)
			.innerJoin(table, eq(table.mediaFileId, schema.mediaFiles.id))
			.where(and(eq(schema.mediaFiles.metadataId, schema.metadata.id), condition)),
	);
}

const RESOLUTION_BUCKETS: ReadonlySet<string> = new Set(METADATA_RESOLUTION_VALUES);

/** The same bucket expression the resolution facet and the filter-options reader report. */
function buildResolutionFilter(value: string): SQL {
	const bucket = value.trim().toLowerCase();
	if (!RESOLUTION_BUCKETS.has(bucket)) return sql`1 = 0`;

	return metadataStreamExists(schema.mediaFileVideoStreams, eq(resolutionBucketExpression(schema.mediaFileVideoStreams.height), bucket));
}

/** Stream language codes come from ffprobe in mixed case, so compare lower-case. */
function buildStreamLanguageFilter(table: MetadataStreamTable & { language: SQLiteColumn }, value: string): SQL {
	const language = value.trim().toLowerCase();
	if (language.length === 0) return sql`1 = 0`;

	return metadataStreamExists(table, sql`lower(${table.language}) = ${language}`);
}

/**
 * Non-correlated set of metadata ids with progress rows for one profile.
 * Materializing the ids once lets SQLite semi-join against a list instead of
 * re-entering media_files for every title on the page.
 */
function watchedStatusIds(profileId: string, extra: SQL[] = []): SQLWrapper {
	return databaseFactory
		.getClient()
		.select({ metadataId: schema.mediaFiles.metadataId })
		.from(schema.mediaFiles)
		.innerJoin(schema.playbackProgress, eq(schema.playbackProgress.mediaFileId, schema.mediaFiles.id))
		.where(and(eq(schema.playbackProgress.profileId, profileId), ...extra));
}

/**
 * Watched-state filter scoped to one profile. The service layers the viewer
 * profile on top of the client-facing status, so the profile never comes from
 * the query string. watched = any file fully watched; in_progress = started
 * but not finished; unwatched = no playback progress at all for this title.
 */
export function buildWatchedStatusFilter(filter: ProfileScopedStatusFilter): SQL | undefined {
	const { profileId, status } = filter;

	if (status === "watched") {
		return inArray(schema.metadata.id, watchedStatusIds(profileId, [eq(schema.playbackProgress.completed, true)]));
	}

	if (status === "in_progress") {
		return inArray(
			schema.metadata.id,
			watchedStatusIds(profileId, [eq(schema.playbackProgress.completed, false), gt(schema.playbackProgress.position, 0)]),
		);
	}

	if (status === "unwatched") {
		// A NULL id in a NOT IN list would make the whole predicate NULL. The
		// schema makes metadata_id non-null, but keep the list explicit.
		return notInArray(schema.metadata.id, watchedStatusIds(profileId, [isNotNull(schema.mediaFiles.metadataId)]));
	}

	return undefined;
}

/** The `user_ratings` subquery the rating probes run over. */
function userRatingProbe(baseWhere: SQL[], extra: SQL[]): SQLWrapper {
	const client = databaseFactory.getClient();

	return client
		.select({ one: sql`1` })
		.from(schema.userRatings)
		.where(and(...baseWhere, ...extra));
}

function userRatingExists(baseWhere: SQL[], ...extra: SQL[]): SQL {
	return exists(userRatingProbe(baseWhere, extra));
}

function userRatingNotExists(baseWhere: SQL[]): SQL {
	return notExists(userRatingProbe(baseWhere, []));
}

/**
 * Profile rating filter (user_ratings 0..2; anything above 0 counts as
 * liked). The service injects the viewer profile, as above.
 */
export function buildUserRatingFilter(filter: ProfileScopedStatusFilter): SQL | undefined {
	const { profileId } = filter;
	const choice = filter.status;

	const baseWhere = [eq(schema.userRatings.metadataId, schema.metadata.id), eq(schema.userRatings.profileId, profileId)];

	if (choice === "liked") {
		return userRatingExists(baseWhere, gt(schema.userRatings.rating, 0));
	}

	if (choice === "disliked") {
		return userRatingExists(baseWhere, eq(schema.userRatings.rating, 0));
	}

	if (choice === "unrated") {
		return userRatingNotExists(baseWhere);
	}

	return undefined;
}

/** Default-list membership (or its absence) for the viewer profile only. */
function buildDefaultListFilter(filter: ProfileScopedBooleanFilter): SQL {
	const probe = databaseFactory
		.getClient()
		.select({ one: sql`1` })
		.from(schema.playlistItems)
		.innerJoin(schema.playlists, eq(schema.playlists.id, schema.playlistItems.playlistId))
		.where(
			and(
				eq(schema.playlistItems.metadataId, schema.metadata.id),
				eq(schema.playlists.profileId, filter.profileId),
				eq(schema.playlists.kind, "watchlist"),
			),
		);

	return filter.enabled ? exists(probe) : notExists(probe);
}

/** History window for the viewer profile, joined through the watched file. */
function buildLastWatchedFilter(filter: ProfileScopedDateFilter, bound: "from" | "to"): SQL {
	const field = bound === "from" ? "lastWatchedFrom" : "lastWatchedTo";
	const date = parseTimestampBound(filter.date, bound, field);

	const condition = bound === "from" ? gte(schema.watchedHistory.watchedAt, date) : lte(schema.watchedHistory.watchedAt, date);

	return exists(
		databaseFactory
			.getClient()
			.select({ one: sql`1` })
			.from(schema.watchedHistory)
			.innerJoin(schema.mediaFiles, eq(schema.mediaFiles.id, schema.watchedHistory.mediaFileId))
			.where(and(eq(schema.mediaFiles.metadataId, schema.metadata.id), eq(schema.watchedHistory.profileId, filter.profileId), condition)),
	);
}

/**
 * Grouped probe kept for the repeated-id edge of `genreMode=all`: a distinct
 * count can never reach a requested length that repeats an id, so such a
 * filter matches nothing — the historical behaviour, preserved deliberately.
 */
function buildAllGenresGroupedFilter(ids: string[]): SQL {
	return exists(
		databaseFactory
			.getClient()
			.select({ one: sql`1` })
			.from(schema.metadataGenres)
			.where(and(eq(schema.metadataGenres.metadataId, schema.metadata.id), inArray(schema.metadataGenres.genreId, ids)))
			.groupBy(schema.metadataGenres.metadataId)
			.having(sql`COUNT(DISTINCT ${schema.metadataGenres.genreId}) = ${ids.length}`),
	);
}

/**
 * One primary-key `EXISTS` probe per distinct genre id, ANDed, so SQLite stops
 * at the first missing genre instead of grouping every title's genre rows. The
 * default any-of mode keeps using the single `IN` relation filter.
 */
function buildAllGenresFilter(value: string): SQL | undefined {
	const ids = parseCommaSeparated(value);
	if (!ids || ids.length === 0) return undefined;

	const distinctIds = unique(ids);
	if (distinctIds.length !== ids.length) return buildAllGenresGroupedFilter(ids);

	const probes = distinctIds.map((genreId) =>
		exists(
			databaseFactory
				.getClient()
				.select({ one: sql`1` })
				.from(schema.metadataGenres)
				.where(and(eq(schema.metadataGenres.metadataId, schema.metadata.id), eq(schema.metadataGenres.genreId, genreId))),
		),
	);

	return and(...probes);
}

function buildGenreIdsFilter(value: string | RepositoryGenreFilter): SQL | undefined {
	if (typeof value !== "string" && value.mode === "all") return buildAllGenresFilter(value.ids);
	const ids = typeof value === "string" ? parseCommaSeparated(value) : parseCommaSeparated(value.ids);

	return buildRelationFilter("genre", ids);
}

function buildExcludeGenresFilter(value: string): SQL | undefined {
	const ids = parseCommaSeparated(value);
	if (!ids || ids.length === 0) return undefined;

	return notExists(
		databaseFactory
			.getClient()
			.select({ one: sql`1` })
			.from(schema.metadataGenres)
			.where(and(eq(schema.metadataGenres.metadataId, schema.metadata.id), inArray(schema.metadataGenres.genreId, ids))),
	);
}

/** The E1b `metadata.ratingValue` denormalization is a 0–10 score maintained by the rating writers. */
function buildRatingBound(bound: "from" | "to", value: number): SQL | undefined {
	if (!isFiniteNumber(value)) return undefined;

	return bound === "from" ? filterGte(schema.metadata.ratingValue, value) : filterLte(schema.metadata.ratingValue, value);
}

function buildLowConfidenceFilter(lowConfidence: boolean | string): SQL | undefined {
	const enabled = coerceBoolean(lowConfidence);
	if (!enabled) return undefined;

	return or(lt(schema.metadata.matchScore, REVIEW_MATCH_SCORE), isNull(schema.metadata.matchScore));
}

/** Base for filters whose value is paired with the viewer profile by the service. */
export interface ProfileScopedFilter {
	profileId: string;
}

export interface ProfileScopedStatusFilter extends ProfileScopedFilter {
	status: string;
}

export interface ProfileScopedBooleanFilter extends ProfileScopedFilter {
	enabled: boolean;
}

export interface ProfileScopedDateFilter extends ProfileScopedFilter {
	date: string;
}

/** `genreMode` is a modifier of `genreIds`, encoded into the value before the where is built. */
export interface RepositoryGenreFilter {
	ids: string;
	mode: "any" | "all";
}

/**
 * Server-derived content-rating ceiling. The service resolves it from the
 * stored profile policy; it is never a client-supplied list filter, so a
 * `fields` or `limit` query cannot opt out of it.
 */
export interface ContentRatingPolicyFilter {
	allowedRatings: readonly string[];
	includeUnrated: boolean;
}

export type MetadataRepositoryFilters = Omit<
	MetadataFilters,
	"watchedStatus" | "userRating" | "inDefaultList" | "lastWatchedFrom" | "lastWatchedTo" | "genreIds" | "genreMode"
> & {
	genreMode?: "any" | "all" | undefined;
	watchedStatus?: ProfileScopedStatusFilter | undefined;
	userRating?: ProfileScopedStatusFilter | undefined;
	inDefaultList?: ProfileScopedBooleanFilter | undefined;
	lastWatchedFrom?: ProfileScopedDateFilter | undefined;
	lastWatchedTo?: ProfileScopedDateFilter | undefined;
	genreIds?: string | RepositoryGenreFilter | undefined;
	/** Viewer profile resolved by the service; used only for profile-scoped filters. */
	viewerProfileId?: string | undefined;
	contentRatingPolicy?: ContentRatingPolicyFilter | undefined;
};

/**
 * Every character ECMAScript `String.prototype.trim` removes: WhiteSpace and
 * LineTerminator. SQLite's one-argument `trim` strips only spaces, so the SQL
 * predicate must name this set to mirror `isRatingAllowed` exactly.
 */
const JS_TRIM_CHARACTERS =
	" \t\n\v\f\r\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

/**
 * Applied explicitly by the list and facet readers; deliberately not a public filter key.
 *
 * The stored rating is compared by its trimmed value, matching `isRatingAllowed`:
 * a padded `" PG "` passes a list that names `"PG"`, and a whitespace-only rating
 * counts as unrated. The policy's own values are compared verbatim — that is what
 * the in-memory decision does with the set it is handed.
 */
export function buildContentRatingPolicyFilter(value: ContentRatingPolicyFilter): SQL {
	return buildContentRatingPolicyFilterFor(schema.metadata.contentRating, value);
}

/** {@link buildContentRatingPolicyFilter} over any metadata rating column (a joined movie or show rating). */
export function buildContentRatingPolicyFilterFor(ratingColumn: SQLiteColumn, value: ContentRatingPolicyFilter): SQL {
	const rating = sql`trim(${ratingColumn}, ${JS_TRIM_CHARACTERS})`;
	const allowed = value.allowedRatings.length === 0 ? sql`0 = 1` : inArray(rating, [...value.allowedRatings]);
	if (!value.includeUnrated) return allowed;

	return anyOf(allowed, isNull(ratingColumn), eq(rating, ""));
}

/**
 * The public metadata sorts the repository serves. `lastWatchedAt` is
 * profile-scoped, so no global index can seek it; the SDK schema omits it and
 * query validation refuses the value.
 */
export const metadataQueryMap: QueryMap<MetadataRepositoryFilters, MetadataSorting> = {
	filters: {
		title: (value: string) => buildTitleSearchFilter(value),
		q: (value: string) => buildQFilter(value),
		startsWith: (value: string) => buildStartsWithFilter(value),
		type: (value: string) => filterEquals(schema.metadata.type, value),
		yearFrom: (value: number) => filterGte(schema.metadata.releaseDate, `${value}-01-01`),
		yearTo: (value: number) => filterLte(schema.metadata.releaseDate, `${value}-12-31`),
		decade: (value: number) => buildDecadeFilter(value),
		releaseDateFrom: (value: string) => filterGte(schema.metadata.releaseDate, value),
		releaseDateTo: (value: string) => filterLte(schema.metadata.releaseDate, value),
		addedFrom: (value: string) => buildTimestampBound(schema.metadata.latestMediaCreatedAt, value, "from", "addedFrom"),
		addedTo: (value: string) => buildTimestampBound(schema.metadata.latestMediaCreatedAt, value, "to", "addedTo"),
		status: (value: string) => filterEquals(schema.metadata.status, value),
		statuses: (value: string) => filterInArray(schema.metadata.status, parseCommaSeparated(value)),
		hasMediaFiles: (value: boolean | string) => buildHasMediaFilesFilter(value),
		available: (value: boolean | string) => buildHasMediaFilesFilter(value),
		hasPoster: (value: boolean | string) => buildHasPosterFilter(value),
		minMatchScore: (value: number) => filterGte(schema.metadata.matchScore, value),
		maxMatchScore: (value: number) => filterLte(schema.metadata.matchScore, value),
		lowConfidence: (value: boolean | string) => buildLowConfidenceFilter(value),
		missingTranslation: (value: boolean | string) => filterEquals(schema.metadata.hasMissingTranslation, coerceBoolean(value)),
		minDurationMinutes: (value: number) => buildDurationFilter("min", value),
		maxDurationMinutes: (value: number) => buildDurationFilter("max", value),
		runtimeFrom: (value: number) => buildDurationFilter("min", value),
		runtimeTo: (value: number) => buildDurationFilter("max", value),
		ratingFrom: (value: number) => buildRatingBound("from", value),
		ratingTo: (value: number) => buildRatingBound("to", value),
		watchedStatus: (value: ProfileScopedStatusFilter) => buildWatchedStatusFilter(value),
		userRating: (value: ProfileScopedStatusFilter) => buildUserRatingFilter(value),
		inDefaultList: (value: ProfileScopedBooleanFilter) => buildDefaultListFilter(value),
		lastWatchedFrom: (value: ProfileScopedDateFilter) => buildLastWatchedFilter(value, "from"),
		lastWatchedTo: (value: ProfileScopedDateFilter) => buildLastWatchedFilter(value, "to"),
		metadataIds: (value: string) => filterInArray(schema.metadata.id, parseCommaSeparated(value)),
		libraryIds: (value: string) => buildRelationFilter("library", parseCommaSeparated(value)),
		companyIds: (value: string) => buildRelationFilter("company", parseCommaSeparated(value)),
		genreIds: (value: string | RepositoryGenreFilter) => buildGenreIdsFilter(value),
		// A modifier of genreIds: always true on its own, the mode is encoded into the value.
		genreMode: () => sql`1 = 1`,
		excludeGenreIds: (value: string) => buildExcludeGenresFilter(value),
		keywordIds: (value: string) => buildRelationFilter("keyword", parseCommaSeparated(value)),
		collectionIds: (value: string) => buildRelationFilter("collection", parseCommaSeparated(value)),
		castIds: (value: string) => buildRelationFilter("cast", parseCommaSeparated(value)),
		crewIds: (value: string) => buildRelationFilter("crew", parseCommaSeparated(value)),
		personIds: (value: string) => buildPersonFilter(parseCommaSeparated(value)),
		fileIds: (value: string) => buildRelationFilter("file", parseCommaSeparated(value)),
		originCountry: (value: string) => filterEquals(schema.metadata.originCountry, value),
		resolution: (value: string) => buildResolutionFilter(value),
		audioLanguage: (value: string) => buildStreamLanguageFilter(schema.mediaFileAudioStreams, value),
		subtitleLanguage: (value: string) => buildStreamLanguageFilter(schema.subtitles, value),
	},
	orderBy: {
		// Stored folded key: accents removed and case ignored, so "Łowca" sorts among the L titles.
		title: schema.metadata.titleKey,
		// Stored folded key of the manual sort override; the writer applies the
		// COALESCE(sortTitle, title) fallback when it fills the column, so a
		// partially filled sortTitle never pushes entries to the end of the list.
		sortTitle: schema.metadata.sortTitleKey,
		releaseDate: schema.metadata.releaseDate,
		budget: schema.metadata.budget,
		revenue: schema.metadata.revenue,
		popularity: schema.metadata.popularity,
		matchScore: schema.metadata.matchScore,
		createdAt: schema.metadata.createdAt,
		updatedAt: schema.metadata.updatedAt,
		// Bumped whenever a media file is linked to the title (a new episode
		// included), unlike createdAt which only records the first insert.
		recentlyAdded: schema.metadata.latestMediaCreatedAt,
		addedAt: schema.metadata.latestMediaCreatedAt,
		rating: schema.metadata.ratingValue,
		runtime: schema.metadata.runtimeSeconds,
		collectionOrder: sql`(SELECT MIN(${schema.metadataCollections.sortOrder}) FROM ${schema.metadataCollections} WHERE ${schema.metadataCollections.metadataId} = ${schema.metadata.id})`,
		castOrder: schema.metadata.castOrder,
	},
	defaults: { sortBy: "title", sortOrder: "asc" },
};

export function buildCollectionOrderBy(collectionIds: string | undefined, sortOrder: "asc" | "desc"): SQL {
	const ids = collectionIds ? parseCommaSeparated(collectionIds) : undefined;
	if (ids?.length === 1) {
		const orderExpression = sql`(
			SELECT ${schema.metadataCollections.sortOrder}
			FROM ${schema.metadataCollections}
			WHERE ${schema.metadataCollections.metadataId} = ${schema.metadata.id}
				AND ${schema.metadataCollections.collectionId} = ${ids[0]}
		)`;

		return sortOrder === "desc" ? desc(orderExpression) : asc(orderExpression);
	}

	return applySorting(schema.metadata.releaseDate, sortOrder);
}
