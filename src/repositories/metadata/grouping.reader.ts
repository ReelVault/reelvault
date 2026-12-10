import { eq, type SQL, sql } from "drizzle-orm";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";

export type MetadataGroupBy = "decade" | "genre" | "none";

export interface CatalogGroup {
	key: string;
	label: string;
	count: number;
}

// Same ISO-year probe the decade facet and filter options use, so a group
// contains exactly the titles its decade filter would return.
const releaseYear = sql`case when ${schema.metadata.releaseDate} glob '[0-9][0-9][0-9][0-9]-*' then cast(substr(${schema.metadata.releaseDate}, 1, 4) as integer) end`;
const decadeOfRelease = sql`${releaseYear} / 10 * 10`;
const decadeKey = sql<string>`coalesce(cast(${decadeOfRelease} as text), 'unknown')`;

// One primary genre per title keeps the page a partition of the groups: a
// title with two genres belongs to one group and appears on one page.
const primaryGenre = sql<string | null>`(select ${schema.metadataGenres.genreId} from ${schema.metadataGenres}
	where ${schema.metadataGenres.metadataId} = ${schema.metadata.id}
	order by ${schema.metadataGenres.genreId} limit 1)`;

// A title can be linked to several libraries; the first path keeps the folder
// order stable and independent of the order files were inserted in.
const folderPath = sql<string>`(select min(${schema.libraryPaths.path}) from ${schema.mediaFiles}
	inner join ${schema.libraryPaths} on ${schema.libraryPaths.libraryId} = ${schema.mediaFiles.libraryId}
	where ${schema.mediaFiles.metadataId} = ${schema.metadata.id})`;

function lastGroupIsNull(key: SQL): SQL {
	return sql`case when ${key} is null then 1 else 0 end`;
}

/** Leading ORDER BY terms: groups first, then folders, both with unknown values last. */
export function groupOrderBy(groupBy: MetadataGroupBy, foldersFirst: boolean): SQL | undefined {
	const terms: SQL[] = [];
	if (groupBy === "decade") terms.push(lastGroupIsNull(decadeOfRelease), decadeKey);
	if (groupBy === "genre") terms.push(lastGroupIsNull(primaryGenre), primaryGenre);
	if (foldersFirst) terms.push(lastGroupIsNull(folderPath), folderPath);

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

/** An ungrouped page omits `groups` instead of shipping an empty array. */
export async function readOptionalGroups(where: SQL | undefined, groupBy: MetadataGroupBy): Promise<CatalogGroup[] | undefined> {
	if (groupBy === "none") return undefined;

	return await readCatalogGroups(where, groupBy);
}
