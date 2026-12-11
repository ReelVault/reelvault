import type { SearchResult, SearchResultType, UniversalSearchResponse } from "@reelvault/sdk/common";
import { inArray, type SQL, sql } from "drizzle-orm";
import { type SQLiteColumn, type SQLiteTable, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { createPageResponse } from "@/integrations/drizzle-orm/query/pagination.utils";
import { filterLike } from "@/integrations/drizzle-orm/query/parsing/filtering.parser";
import { buildContentRatingPolicyFilter, type ContentRatingPolicyFilter } from "@/repositories/catalog/metadata/metadata-filters.utils";
import { ftsMatchQuery } from "@/utils/media/media-match/fts-query.utils";
import { normalizeSearchText, titlePrefixPatterns } from "@/utils/media/media-match/search-relevance.utils";

/**
 * FTS5 virtual tables are trigger-maintained in a raw migration, so drizzle-kit
 * cannot express them in the application schema. These handles let Drizzle
 * quote their names from a table object instead of spelling them in raw SQL.
 */
const metadataFts = sqliteTable("metadata_fts", {
	metadataId: text("metadata_id"),
	title: text("title"),
	originalTitle: text("original_title"),
});
const peopleFts = sqliteTable("people_fts", {
	personId: text("person_id"),
	name: text("name"),
});

const IMAGE_PATH_PREFIX = "/v1/images/";
const YEAR_PATTERN = "[0-9][0-9][0-9][0-9]-*";
/** Ranking groups follow the SDK's type order; titles rank before all other entity kinds. */
const TYPE_ORDER: Readonly<Record<SearchResultType, number>> = {
	movie: 0,
	tv_show: 0,
	person: 1,
	collection: 2,
	genre: 3,
	keyword: 4,
	company: 5,
	episode: 6,
};

interface HitRow {
	type: SearchResultType;
	id: string;
	title: string;
	subtitle: string | null;
	imagePath: string | null;
	year: number | null;
	score: number | null;
}

export interface UniversalSearchInput {
	/** Trimmed, 2–200 character query (validated by the SDK query schema at the HTTP boundary). */
	q: string;
	types?: readonly SearchResultType[] | undefined;
	page: number;
	limit: number;
	/** Server-derived rating ceiling applied to the title branches; not a client parameter. */
	contentRatingPolicy?: ContentRatingPolicyFilter | undefined;
}

interface NamedSource {
	type: SearchResultType;
	table: SQLiteTable & { id: SQLiteColumn; name: SQLiteColumn };
	imageId?: SQLiteColumn | SQL | undefined;
	subtitle?: SQLiteColumn | undefined;
}

function typeSet(types: UniversalSearchInput["types"]): ReadonlySet<SearchResultType> | undefined {
	return types === undefined ? undefined : new Set(types);
}

function wanted(types: ReadonlySet<SearchResultType> | undefined, type: SearchResultType): boolean {
	return types === undefined || types.has(type);
}

/** A card's image is served by the public image route; only the image id is stored in the database. */
function imageExpression(imageId: SQLiteColumn | SQL | undefined): SQL {
	if (!imageId) return sql`null`;

	// Concatenating NULL yields NULL in SQLite, so this keeps the same null
	// result without evaluating a correlated subquery twice per hit.
	return sql`${IMAGE_PATH_PREFIX} || ${imageId}`;
}

function literalMatch(needle: string, column: SQLiteColumn): SQL {
	return sql`lower(${column}) = lower(${needle})`;
}

/**
 * GLOB is case-sensitive, so the prefix variants cover the capitalizations a user types.
 * The column is used directly: wrapping it in coalesce would hide the prefix
 * index from SQLite and turn every search into a full scan of people (283k rows
 * in the production catalog). A NULL name cannot match a non-empty prefix, so
 * dropping coalesce keeps the same result.
 */
function prefixMatch(patterns: readonly string[], column: SQLiteColumn): SQL {
	return sql.join(
		patterns.map((pattern) => sql`${column} GLOB ${pattern}`),
		sql` or `,
	);
}

/**
 * Exact, prefix and ordinary matches are tiers, so an exact hit cannot be
 * buried by bm25 or by a more popular title with the same prefix.
 */
function titleTier(needle: string, patterns: readonly string[], wordPatterns: readonly string[], columns: readonly SQLiteColumn[]): SQL {
	const exact = sql.join(
		columns.map((column) => literalMatch(needle, column)),
		sql` or `,
	);
	const wordPrefix = sql.join(
		columns.map((column) => prefixMatch(wordPatterns, column)),
		sql` or `,
	);
	const prefix = sql.join(
		columns.map((column) => prefixMatch(patterns, column)),
		sql` or `,
	);

	return sql`case when (${exact}) then 0 when (${wordPrefix}) then 1 when (${prefix}) then 2 else 3 end`;
}

function prefixCondition(patterns: readonly string[], columns: readonly SQLiteColumn[]): SQL {
	return sql.join(
		columns.map((column) => prefixMatch(patterns, column)),
		sql` or `,
	);
}

/** A title's poster is resolved only for the rows that survive paging. */
function metadataPoster(metadataId: SQL): SQL {
	return sql`(select mi.image_id from ${schema.metadataImages} mi
		where mi.metadata_id = ${metadataId} and mi.image_type = 'poster' limit 1)`;
}

/** A collection has no image of its own; its poster comes from one of its titles. */
function collectionPoster(collectionId: SQL): SQL {
	return sql`(select mi.image_id from ${schema.metadataCollections} mc
		join ${schema.metadataImages} mi on mi.metadata_id = mc.metadata_id and mi.image_type = 'poster'
		where mc.collection_id = ${collectionId} limit 1)`;
}

/** The first cast role or crew job shown under a person's name. */
function personRole(personId: SQL): SQL {
	return sql`coalesce(
		(select c.role from ${schema.metadataCast} c where c.person_id = ${personId}
			order by c.sort_order, c.role limit 1),
		(select cr.job from ${schema.metadataCrew} cr where cr.person_id = ${personId}
			order by cr.job limit 1)
	)`;
}

function scoreExpression(): SQL {
	return sql`case
		when rankTier = 0 then 1.0
		when rankTier = 1 then 0.9
		when rankTier = 2 then 0.8
		when rankGroup <= 1 then round(1.0 / (1.0 + abs(rankSecondary)), 4)
		else 0.7
	end`;
}

function personFields(rankTier: SQL, rankSecondary: SQL, rankSource: number): SQL {
	return sql`
		${"person"} as type,
		${schema.people.id} as id,
		${schema.people.name} as title,
		null as subtitle,
		${imageExpression(schema.people.imageId)} as imagePath,
		null as year,
		1 as rankGroup,
		${rankTier} as rankTier,
		${rankSource} as rankSource,
		${rankSecondary} as rankSecondary,
		0 as rankType`;
}

/** One named-entity branch: exact/prefix/contains tiers within the entity's own rank group. */
function namedSource(source: NamedSource, needle: string, patterns: readonly string[], wordPatterns: readonly string[]): SQL {
	const { table, type } = source;
	const tier = titleTier(needle, patterns, wordPatterns, [table.name]);
	const subtitle = source.subtitle ?? sql`null`;

	return sql`select
		${type} as type,
		${table.id} as id,
		${table.name} as title,
		${subtitle} as subtitle,
		${imageExpression(source.imageId)} as imagePath,
		null as year,
		${TYPE_ORDER[type]} as rankGroup,
		${tier} as rankTier,
		0 as rankSource,
		length(${table.name}) as rankSecondary,
		${TYPE_ORDER[type]} as rankType
		from ${table}
		where ${filterLike(table.name, needle)}`;
}

interface TitleSourceOptions {
	needle: string;
	patterns: readonly string[];
	wordPatterns: readonly string[];
	match: string;
	types: ReadonlySet<SearchResultType> | undefined;
	contentRatingPolicy: ContentRatingPolicyFilter | undefined;
}

/** Titles: FTS covers words anywhere (including the original title); an indexed GLOB seek covers exact/prefix hits. */
function titleSources({ needle, patterns, wordPatterns, match, types, contentRatingPolicy }: TitleSourceOptions): SQL[] {
	const movieTypes = (["movie", "tv_show"] as const).filter((type) => wanted(types, type));
	if (movieTypes.length === 0) return [];

	const columns = [schema.metadata.title, schema.metadata.originalTitle];
	const tier = titleTier(needle, patterns, wordPatterns, columns);
	// Only the indexed title column drives the prefix seek; original-title
	// prefixes stay in the FTS branch, which already searches that column.
	const titlePrefix = prefixCondition(patterns, [schema.metadata.title]);
	const year = sql`case when ${schema.metadata.releaseDate} glob ${YEAR_PATTERN}
		then cast(substr(${schema.metadata.releaseDate}, 1, 4) as integer) end`;
	const fields = (rankTier: SQL, rankSecondary: SQL, rankSource: number): SQL => sql`
		${schema.metadata.type} as type,
		${schema.metadata.id} as id,
		${schema.metadata.title} as title,
		substr(${schema.metadata.releaseDate}, 1, 4) as subtitle,
		null as imagePath,
		${year} as year,
		0 as rankGroup,
		${rankTier} as rankTier,
		${rankSource} as rankSource,
		${rankSecondary} as rankSecondary,
		case when ${schema.metadata.type} = 'movie' then 0 else 1 end as rankType`;
	// A restricted profile's ceiling is part of the title branches, so the
	// window count and the page both see only allowed titles.
	const allowed = contentRatingPolicy ? sql`and ${buildContentRatingPolicyFilter(contentRatingPolicy)}` : sql``;

	return [
		sql`select ${fields(tier, sql`bm25(${metadataFts}, 1.0, 0.5)`, 1)}
			from ${metadataFts}
			join ${schema.metadata} on ${schema.metadata.id} = ${metadataFts.metadataId}
			where ${metadataFts} match ${match}
				and ${inArray(schema.metadata.type, movieTypes)}
				and not (${titlePrefix})
				${allowed}`,
		sql`select ${fields(tier, sql`length(${schema.metadata.title})`, 0)}
			from ${schema.metadata}
			where (${titlePrefix}) and ${inArray(schema.metadata.type, movieTypes)}
				${allowed}`,
	];
}

/** People use the same split; `subtitle` carries the first cast role or crew job. */
function peopleSources(
	needle: string,
	patterns: readonly string[],
	wordPatterns: readonly string[],
	match: string,
	types: ReadonlySet<SearchResultType> | undefined,
): SQL[] {
	if (!wanted(types, "person")) return [];

	const columns = [schema.people.name];
	const tier = titleTier(needle, patterns, wordPatterns, columns);
	const prefix = prefixCondition(patterns, columns);

	return [
		sql`select ${personFields(sql`3`, sql`bm25(${peopleFts}, 1.0)`, 1)}
			from ${peopleFts}
			join ${schema.people} on ${schema.people.id} = ${peopleFts.personId}
			where ${peopleFts} match ${match} and not (${prefix})`,
		sql`select ${personFields(tier, sql`length(${schema.people.name})`, 0)}
			from ${schema.people}
			where ${prefix}`,
	];
}

function toResult(row: HitRow): SearchResult {
	const result: SearchResult = { type: row.type, id: row.id, title: row.title };
	if (row.subtitle !== null) result.subtitle = row.subtitle;
	if (row.imagePath !== null) result.imagePath = row.imagePath;
	if (row.year !== null) result.year = row.year;
	if (row.score !== null) result.score = row.score;

	return result;
}

function emptyPage(page: number, limit: number): UniversalSearchResponse {
	return createPageResponse({ total: 0, pagination: { page, limit, offset: (page - 1) * limit }, data: [] });
}

/**
 * One SQL page across every supported entity kind: the union is counted and
 * ordered by SQLite before LIMIT/OFFSET, so deep pages never materialize the
 * whole result set in JS.
 *
 * Episodes are deliberately excluded: they are children of a series with no
 * dedicated FTS index, and their short generic titles would crowd out titles,
 * people and collections. Callers reach them through a matching tv_show.
 */
export function searchUniversal({ q, types, page, limit, contentRatingPolicy }: UniversalSearchInput): Promise<UniversalSearchResponse> {
	const needle = normalizeSearchText(q);
	const patterns = titlePrefixPatterns(q);
	const wordPatterns = patterns.map((pattern) => `${pattern.slice(0, -1)} *`);
	const match = ftsMatchQuery(q);
	if (!needle || patterns.length === 0 || !match) return Promise.resolve(emptyPage(page, limit));

	const selected = typeSet(types);
	// Lookup tables have no FTS index; escaped LIKE scans them, but they stay
	// small and the union is still counted and paged as a whole in SQL.
	const namedSources: NamedSource[] = [
		// Collection posters need a join through metadata_collections; the outer
		// page query resolves them for the few rows it returns.
		{ type: "collection", table: schema.collections },
		{ type: "genre", table: schema.genres },
		{ type: "keyword", table: schema.keywords },
		{ type: "company", table: schema.companies, imageId: schema.companies.imageId, subtitle: schema.companies.originalName },
	];
	const branches = [
		...titleSources({ needle, patterns, wordPatterns, match, types: selected, contentRatingPolicy }),
		...peopleSources(needle, patterns, wordPatterns, match, selected),
		...namedSources.filter((source) => wanted(selected, source.type)).map((source) => namedSource(source, needle, patterns, wordPatterns)),
	];
	if (branches.length === 0) return Promise.resolve(emptyPage(page, limit));

	const union = sql.join(branches, sql` union all `);
	// The window count sees every union row before the outer LIMIT/OFFSET, so
	// one statement counts and pages the same traversal instead of running it twice.
	const countedUnion = sql`select hits.*, count(*) over () as total from (${union}) as hits`;
	const pageQuery = sql`select
		p.type as type, p.id as id, p.title as title,
		case when p.type = 'person' then ${personRole(sql`p.id`)} else p.subtitle end as subtitle,
		case
			when p.type in ('movie', 'tv_show') then ${IMAGE_PATH_PREFIX} || (${metadataPoster(sql`p.id`)})
			when p.type = 'collection' then ${IMAGE_PATH_PREFIX} || (${collectionPoster(sql`p.id`)})
			else p.imagePath
		end as imagePath,
		p.year as year, ${scoreExpression()} as score, p.total as total
		from (select counted.* from (${countedUnion}) as counted
			order by rankGroup, rankTier, rankSource, rankSecondary, rankType, id
			limit ${limit} offset ${(page - 1) * limit}) as p`;
	const client = databaseFactory.getClient();
	const rows = client.all<HitRow & { total: number }>(pageQuery);
	// A page past the end has no row to carry the count; probe it only then.
	// On page 1 an empty page means the union had no hits at all, so its total is 0.
	let total = rows[0]?.total ?? 0;
	if (rows.length === 0 && page > 1) {
		const counts = client.all<{ total: number }>(sql`select count(*) as total from (${union}) as hits`);
		total = counts[0]?.total ?? 0;
	}
	return Promise.resolve(
		createPageResponse({ total, pagination: { page, limit, offset: (page - 1) * limit }, data: rows.map((row) => toResult(row)) }),
	);
}
