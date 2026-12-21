import { eq, type SQL, sql } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { MIB } from "@/utils/bytes/bytes.utils";
import { MemoryCache } from "@/utils/cache/memory.cache";

import { metadataDecadeOfRelease } from "./release-year.utils";

export type MetadataGroupBy = "decade" | "genre" | "none";

export interface CatalogGroup {
	key: string;
	label: string;
	count: number;
}

// The shared ISO-year probe, so a group contains exactly the titles its decade filter would return.
const decadeKey = sql<string>`coalesce(cast(${metadataDecadeOfRelease} as text), 'unknown')`;

// One primary genre per title keeps the page a partition of the groups: a
// title with two genres belongs to one group and appears on one page.
const primaryGenre = sql<string | null>`(select ${schema.metadataGenres.genreId} from ${schema.metadataGenres}
	where ${schema.metadataGenres.metadataId} = ${schema.metadata.id}
	order by ${schema.metadataGenres.genreId} limit 1)`;

// A title can be linked to several libraries; the stored folder path keeps the
// smallest one, so the folder order stays stable and independent of the order
// files were inserted in (metadata.folderPath, maintained by the writers).
// One probe per row: SQLite orders storage classes NULL < numeric < TEXT < BLOB,
// so a blob sentinel sorts after every text path — titles without a library path
// stay last, exactly as the former (is-null, path) term pair ordered them.
const folderOrder = sql`coalesce(${schema.metadata.folderPath}, zeroblob(1))`;

// Same single-probe shape for the genre key: every genre id is TEXT, so the blob
// sentinel sorts after all of them — titles without a genre stay last, exactly
// as the former (is-null, genre) term pair ordered them.
const genreOrder = sql`coalesce(${primaryGenre}, zeroblob(1))`;

function lastGroupIsNull(key: SQL): SQL {
	return sql`case when ${key} is null then 1 else 0 end`;
}

/** Leading ORDER BY terms: groups first, then folders, both with unknown values last. */
export function groupOrderBy(groupBy: MetadataGroupBy, foldersFirst: boolean): SQL | undefined {
	const terms: SQL[] = [];
	if (groupBy === "decade") terms.push(lastGroupIsNull(metadataDecadeOfRelease), decadeKey);
	if (groupBy === "genre") terms.push(genreOrder);
	if (foldersFirst) terms.push(folderOrder);

	return terms.length > 0 ? sql.join(terms, sql`, `) : undefined;
}

function orderGroups(groups: CatalogGroup[]): CatalogGroup[] {
	return groups.toSorted((left, right) => {
		if (left.key === "unknown") return right.key === "unknown" ? 0 : 1;
		if (right.key === "unknown") return -1;

		return left.key.localeCompare(right.key);
	});
}

async function decadeGroups(where: SQL | undefined): Promise<CatalogGroup[]> {
	const rows = await databaseFactory
		.getClient()
		.select({ key: decadeKey, count: sql<number>`count(*)`.mapWith(Number) })
		.from(schema.metadata)
		.where(where)
		.groupBy(decadeKey);

	return orderGroups(rows.map((row) => ({ key: row.key, label: row.key === "unknown" ? "Unknown" : `${row.key}s`, count: row.count })));
}

async function genreGroups(where: SQL | undefined): Promise<CatalogGroup[]> {
	const rows = await databaseFactory
		.getClient()
		.select({ key: primaryGenre, label: schema.genres.name, count: sql<number>`count(*)`.mapWith(Number) })
		.from(schema.metadata)
		.leftJoin(schema.genres, eq(schema.genres.id, primaryGenre))
		.where(where)
		.groupBy(primaryGenre, schema.genres.name);

	return orderGroups(rows.map((row) => ({ key: row.key ?? "unknown", label: row.label ?? "Unknown", count: row.count })));
}

/** One grouped query over the same filters as the page, never over the page's rows alone. */
export async function readCatalogGroups(where: SQL | undefined, groupBy: Exclude<MetadataGroupBy, "none">): Promise<CatalogGroup[]> {
	if (groupBy === "decade") return await decadeGroups(where);

	return await genreGroups(where);
}

/**
 * A page turn recomputes the same aggregate over the whole filtered set; the
 * count beside it is already cached for 10 s, so the groups share that TTL and
 * contract: group counts may trail a write by up to 10 s. The caller's filter
 * signature is part of the key, so two different filter sets never share an entry.
 */
const GROUPS_CACHE_TTL_MS = 10_000;
const GROUPS_CACHE_MAX_SIZE = 250;
const GROUPS_CACHE_MAX_WEIGHT = MIB;
const GROUP_ENTRY_OVERHEAD_BYTES = 64;

const groupsCache = new MemoryCache<CatalogGroup[]>({
	ttlMs: GROUPS_CACHE_TTL_MS,
	maxSize: GROUPS_CACHE_MAX_SIZE,
	maxWeight: GROUPS_CACHE_MAX_WEIGHT,
	weigh: (groups) =>
		groups.reduce(
			(bytes, group) => bytes + Buffer.byteLength(group.key, "utf8") + Buffer.byteLength(group.label, "utf8") + 32,
			GROUP_ENTRY_OVERHEAD_BYTES,
		),
	name: "db.groups",
});

/** Drops every cached group aggregate; tests call it between cases so one case's groups never answer for the next. */
export function clearGroupsCache(): void {
	groupsCache.clear();
}

/** An ungrouped page omits `groups` instead of shipping an empty array. */
export async function readOptionalGroups(
	where: SQL | undefined,
	groupBy: MetadataGroupBy,
	cacheKey: string,
): Promise<CatalogGroup[] | undefined> {
	if (groupBy === "none") return undefined;

	return await groupsCache.getOrSet(`${groupBy}:${cacheKey}`, () => readCatalogGroups(where, groupBy));
}
