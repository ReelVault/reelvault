import type { SearchResult, SearchResultType, UniversalSearchResponse } from "@reelvault/sdk/common";
import { inArray, type SQL, sql } from "drizzle-orm";
import { type SQLiteColumn, type SQLiteTable, sqliteTable, text } from "drizzle-orm/sqlite-core";

import { MINUTE } from "@/config/server/server.constants";
import { type SystemResourcesService, systemResourcesService } from "@/config/system-resources.service";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { createPageResponse } from "@/integrations/drizzle-orm/query/pagination.utils";
import { filterLike } from "@/integrations/drizzle-orm/query/parsing/filtering.parser";
import { MIB } from "@/utils/bytes/bytes.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { ftsMatchQuery } from "@/utils/media/media-match/fts-query.utils";
import { normalizeSearchText, titlePrefixPatterns } from "@/utils/media/media-match/search-relevance.utils";

import { buildContentRatingPolicyFilter, type ContentRatingPolicyFilter } from "./metadata-filters.utils";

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
	// External-content FTS5 over `people`: the UNINDEXED column carries the
	// content table's own `id`, so there is no separate person_id column.
	id: text("id"),
	name: text("name"),
});

const IMAGE_PATH_PREFIX = "/v1/images/";
const YEAR_PATTERN = "[0-9][0-9][0-9][0-9]-*";

/**
 * Named entities (collections, genres, keywords, companies) have no FTS
 * index, so a contains-match scans their table on every page. The matched
 * rows depend only on the normalized needle, so they are cached per
 * (needle, generation) — the generation is bumped by every catalog write
 * path (see `clearUniversalSearchNamedCache`), retiring stale rows the way
 * the similar-ids cache retires its windows. A cached page feeds the union
 * as a VALUES branch, so titles/people still page in SQL and the total
 * stays exact. Above the row cap a VALUES branch would bind more
 * parameters than the scan costs, so those terms keep the scanning branch.
 */
const NAMED_SOURCE_CACHE_TTL_MS = 10 * MINUTE;
const NAMED_SOURCE_CACHE_MAX_SIZE = 256;

/** 4 MiB per GiB: 4 MiB at 1 GiB, 8 MiB at 2 GiB and above — the previous fixed budget. The 4 MiB floor (also the unknown-RAM budget) still holds dozens of worst-case 512-row needle entries at roughly 95 KiB weighed each, and far more typical few-row needles. */
export function namedSourceCacheBudget(resources: Pick<SystemResourcesService, "getRamScaled">): number {
	return resources.getRamScaled(4 * MIB, 4 * MIB, 8 * MIB);
}
const NAMED_SOURCE_MAX_CACHED_ROWS = 512;
/** Object and array overhead per cached named row, on top of its strings. */
const NAMED_ROW_OVERHEAD_BYTES = 128;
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

/** One named-entity match, in the shape the union's named branch selects. */
interface NamedHitRow {
	id: string;
	title: string;
	subtitle: string | null;
	imagePath: string | null;
	rankTier: number;
	rankSecondary: number;
}

type UniversalSearchClient = ReturnType<typeof databaseFactory.getClient>;

function weighNamedRows(rows: readonly NamedHitRow[]): number {
	let weight = 64;
	for (const row of rows) {
		weight += row.id.length + row.title.length + (row.subtitle?.length ?? 0) + (row.imagePath?.length ?? 0) + NAMED_ROW_OVERHEAD_BYTES;
	}

	return weight;
}

const namedSourceCache = new MemoryCache<NamedHitRow[]>({
	ttlMs: NAMED_SOURCE_CACHE_TTL_MS,
	maxSize: NAMED_SOURCE_CACHE_MAX_SIZE,
	maxWeight: namedSourceCacheBudget(systemResourcesService),
	weigh: weighNamedRows,
	name: "catalog.universalNamed",
});

let namedGeneration = 0;

/** Drops the cached named-entity matches — call on catalog writes that can rename, add or remove one. */
export function clearUniversalSearchNamedCache(): void {
	namedGeneration++;
	namedSourceCache.clear();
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

/** A person's image is resolved only for the rows that survive paging, like a title's poster. */
function personImage(personId: SQL): SQL {
	return sql`(select pe.image_id from ${schema.people} pe where pe.id = ${personId} limit 1)`;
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

/** Person hits carry no image; the outer page resolves it, so both branches stay on their index/FTS alone. */
function personFields(id: SQLiteColumn, title: SQLiteColumn, rankTier: SQL, rankSecondary: SQL, rankSource: number): SQL {
	return sql`
		${"person"} as type,
		${id} as id,
		${title} as title,
		null as subtitle,
		null as imagePath,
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

/**
 * The named branch's rows on their own, so a miss can cache them for later pages
 * and terms. The read stops one row past the cache cap: that extra row is only
 * the overflow signal that sends wide terms to the scanning branch, so a term
 * can never materialize (and then discard) thousands of rows here.
 */
function namedHitRows(
	source: NamedSource,
	needle: string,
	patterns: readonly string[],
	wordPatterns: readonly string[],
	client: UniversalSearchClient,
): NamedHitRow[] {
	const { table } = source;
	const tier = titleTier(needle, patterns, wordPatterns, [table.name]);
	const subtitle = source.subtitle ?? sql`null`;

	return client.all<NamedHitRow>(sql`select
		${table.id} as id,
		${table.name} as title,
		${subtitle} as subtitle,
		${imageExpression(source.imageId)} as imagePath,
		${tier} as rankTier,
		length(${table.name}) as rankSecondary
		from ${table}
		where ${filterLike(table.name, needle)}
		limit ${NAMED_SOURCE_MAX_CACHED_ROWS + 1}`);
}

/** Cached named rows as a VALUES branch: same columns and rank constants as `namedSource`, no table scan. */
function namedValuesSource(source: NamedSource, rows: readonly NamedHitRow[]): SQL {
	const rankGroup = TYPE_ORDER[source.type];
	const values = sql.join(
		rows.map((row) => sql`(${row.id}, ${row.title}, ${row.subtitle}, ${row.imagePath}, ${row.rankTier}, ${row.rankSecondary})`),
		sql`, `,
	);

	return sql`select
		${source.type} as type,
		v.column1 as id,
		v.column2 as title,
		v.column3 as subtitle,
		v.column4 as imagePath,
		null as year,
		${rankGroup} as rankGroup,
		v.column5 as rankTier,
		0 as rankSource,
		v.column6 as rankSecondary,
		${rankGroup} as rankType
		from (values ${values}) as v`;
}

/**
 * The named branch for one entity kind: cached rows when the needle was
 * seen this generation, a fresh scan (now cached) on a miss, and the
 * original scanning branch when the match set is too wide to cache.
 * Returns nothing when the entity kind matched nothing.
 */
function namedBranch(
	source: NamedSource,
	needle: string,
	patterns: readonly string[],
	wordPatterns: readonly string[],
	client: UniversalSearchClient,
): SQL | undefined {
	const key = `${namedGeneration}\u0000${source.type}\u0000${needle}`;
	const cached = namedSourceCache.get(key);
	if (cached !== null) {
		if (cached.length === 0) return undefined;

		return namedValuesSource(source, cached);
	}

	const rows = namedHitRows(source, needle, patterns, wordPatterns, client);
	if (rows.length > NAMED_SOURCE_MAX_CACHED_ROWS) return namedSource(source, needle, patterns, wordPatterns);

	namedSourceCache.set(key, rows);
	if (rows.length === 0) return undefined;

	return namedValuesSource(source, rows);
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

/**
 * People use the same split; `subtitle` carries the first cast role or crew job.
 * The FTS branch reads id and name from `people_fts` itself — trigger-maintained
 * from `people`, so the values are the same — instead of joining `people` for
 * every match only to fetch the image the outer page resolves anyway.
 */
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
	const ftsPrefix = prefixCondition(patterns, [peopleFts.name]);

	return [
		sql`select ${personFields(peopleFts.id, peopleFts.name, sql`3`, sql`bm25(${peopleFts}, 1.0)`, 1)}
			from ${peopleFts}
			where ${peopleFts} match ${match} and not (${ftsPrefix})`,
		sql`select ${personFields(schema.people.id, schema.people.name, tier, sql`length(${schema.people.name})`, 0)}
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
	// Lookup tables have no FTS index; their matches are cached per needle
	// (see the named-source cache above), but the union is still
	// counted and paged as a whole in SQL.
	const namedSources: NamedSource[] = [
		// Collection posters need a join through metadata_collections; the outer
		// page query resolves them for the few rows it returns.
		{ type: "collection", table: schema.collections },
		{ type: "genre", table: schema.genres },
		{ type: "keyword", table: schema.keywords },
		{ type: "company", table: schema.companies, imageId: schema.companies.imageId, subtitle: schema.companies.originalName },
	];
	const client = databaseFactory.getClient();
	const branches = [
		...titleSources({ needle, patterns, wordPatterns, match, types: selected, contentRatingPolicy }),
		...peopleSources(needle, patterns, wordPatterns, match, selected),
	];
	for (const source of namedSources) {
		if (!wanted(selected, source.type)) continue;

		const branch = namedBranch(source, needle, patterns, wordPatterns, client);
		if (branch) branches.push(branch);
	}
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
			when p.type = 'person' then ${IMAGE_PATH_PREFIX} || (${personImage(sql`p.id`)})
			when p.type = 'collection' then ${IMAGE_PATH_PREFIX} || (${collectionPoster(sql`p.id`)})
			else p.imagePath
		end as imagePath,
		p.year as year, ${scoreExpression()} as score, p.total as total
		from (select counted.* from (${countedUnion}) as counted
			order by rankGroup, rankTier, rankSource, rankSecondary, rankType, id
			limit ${limit} offset ${(page - 1) * limit}) as p`;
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
