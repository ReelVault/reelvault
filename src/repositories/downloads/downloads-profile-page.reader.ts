import type { MetadataType } from "@reelvault/sdk/common";
import { and, asc, count, desc, eq, getTableColumns, sql } from "drizzle-orm";

import type { DownloadStatus } from "@/integrations/drizzle-orm/constants/downloads.constants";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { anyOf, filterLike } from "@/integrations/drizzle-orm/query/parsing/filtering.parser";
import { withTiebreaker } from "@/integrations/drizzle-orm/query/parsing/sorting.parser";
import { buildContentRatingPolicyFilter, type ContentRatingPolicyFilter } from "@/repositories/catalog/metadata-filters.utils";

type DownloadRow = typeof schema.downloads.$inferSelect;

export interface DownloadProfilePageQuery {
	profileId: string;
	id?: string | undefined;
	limit: number;
	offset: number;
	status?: DownloadStatus | undefined;
	type?: "movie" | "series" | undefined;
	sortBy?: "createdAt" | "title" | "size" | "status" | "fileName" | undefined;
	sortOrder?: "asc" | "desc" | undefined;
	q?: string | undefined;
	/**
	 * Whether the page select carries the display columns (title and episode facts). Unset keeps
	 * the full read for internal callers; `false` selects only the job columns plus the core
	 * `metadataId`, while the joins the WHERE and ORDER BY reference still run.
	 */
	includeDisplay?: boolean | undefined;
	/**
	 * The viewing profile's content-rating ceiling, resolved by the service. When set, only downloads
	 * whose title passes the ceiling survive — in the page rows and in the count alike, so search,
	 * sort and paging never see a hidden title. Unset (unrestricted profile) adds no predicate.
	 */
	contentRatingPolicy?: ContentRatingPolicyFilter | undefined;
}

/** A job plus the title/episode facts the downloads page needs to label it. */
export type DownloadProfilePageRow = DownloadRow & {
	metadataId: string | null;
	mediaType: MetadataType | null;
	title: string | null;
	seasonNumber: number | null;
	episodeNumber: number | null;
	episodeTitle: string | null;
};

const PROFILE_SORT_COLUMNS = {
	createdAt: schema.downloads.createdAt,
	title: schema.metadata.title,
	size: schema.downloads.sizeBytes,
	status: schema.downloads.status,
	fileName: schema.downloads.fileName,
} as const;

const downloadColumns = getTableColumns(schema.downloads);

const profilePageColumns = {
	...downloadColumns,
	metadataId: schema.metadata.id,
	mediaType: schema.metadata.type,
	title: schema.metadata.title,
	seasonNumber: schema.seasons.seasonNumber,
	episodeNumber: schema.episodes.episodeNumber,
	episodeTitle: schema.episodes.title,
};

/**
 * The display-free page shape: the job columns plus the core title id read from the media file
 * (foreign keys keep it equal to the metadata row's id), with the display columns present as
 * nulls so the row type is unchanged.
 */
const profilePageCoreColumns = {
	...downloadColumns,
	metadataId: sql<string | null>`${schema.mediaFiles.metadataId}`,
	mediaType: sql<MetadataType | null>`null`,
	title: sql<string | null>`null`,
	seasonNumber: sql<number | null>`null`,
	episodeNumber: sql<number | null>`null`,
	episodeTitle: sql<string | null>`null`,
};

/** `profileId` and `status` lead with the indexed columns; the joins only narrow an already-small page. */
function profilePageWhere(query: DownloadProfilePageQuery) {
	const conditions = [eq(schema.downloads.profileId, query.profileId), ...(query.id ? [eq(schema.downloads.id, query.id)] : [])];
	if (query.status) conditions.push(eq(schema.downloads.status, query.status));
	if (query.contentRatingPolicy) {
		const policy = query.contentRatingPolicy;
		conditions.push(
			sql`${schema.mediaFiles.metadataId} IN (SELECT ${schema.metadata.id} FROM ${schema.metadata} WHERE ${buildContentRatingPolicyFilter(policy)})`,
		);
	}
	if (query.type) conditions.push(eq(schema.metadata.type, query.type === "series" ? "tv_show" : "movie"));

	const term = query.q?.trim();
	if (term) {
		conditions.push(
			anyOf(
				filterLike(schema.downloads.id, term),
				filterLike(schema.downloads.fileName, term),
				filterLike(schema.metadata.title, term),
				filterLike(schema.episodes.title, term),
			),
		);
	}

	return and(...conditions);
}

/**
 * One page of one profile's downloads. The filter leads with the profile and status indexes, and
 * the id tiebreaker keeps equal sort keys in a stable order across pages.
 */
export async function findDownloadsProfilePage(
	query: DownloadProfilePageQuery,
): Promise<{ data: DownloadProfilePageRow[]; total: number }> {
	const where = profilePageWhere(query);
	const sortBy = query.sortBy ?? "createdAt";
	const sortOrder = query.sortOrder ?? "desc";
	const orderColumn = PROFILE_SORT_COLUMNS[sortBy];
	const order = withTiebreaker(sortOrder === "asc" ? asc(orderColumn) : desc(orderColumn), schema.downloads.id, sortOrder);

	const client = databaseFactory.getClient();
	const hasSearch = Boolean(query.q?.trim());
	// The COUNT keeps only the joins its WHERE references (type → metadata, search → metadata + episodes,
	// the rating ceiling → media files for its metadata id); seasons is selected only by the page, and
	// with none of those filters the joins repeat PK lookups per row.
	let countQuery = client.select({ total: count() }).from(schema.downloads).$dynamic();
	if (query.type || hasSearch || query.contentRatingPolicy) {
		countQuery = countQuery.leftJoin(schema.mediaFiles, eq(schema.downloads.mediaFileId, schema.mediaFiles.id));
		if (query.type || hasSearch) {
			countQuery = countQuery.leftJoin(schema.metadata, eq(schema.mediaFiles.metadataId, schema.metadata.id));
		}
	}
	if (hasSearch) countQuery = countQuery.leftJoin(schema.episodes, eq(schema.mediaFiles.episodeId, schema.episodes.id));

	// The page keeps the joins its WHERE/ORDER BY reference even when the display columns are not
	// selected: type and search read metadata, search reads episodes, the title sort reads
	// metadata.title, and the media file join always runs because it carries the core metadataId.
	if (query.includeDisplay !== false) {
		const [rows, totals] = await Promise.all([
			client
				.select(profilePageColumns)
				.from(schema.downloads)
				.leftJoin(schema.mediaFiles, eq(schema.downloads.mediaFileId, schema.mediaFiles.id))
				.leftJoin(schema.metadata, eq(schema.mediaFiles.metadataId, schema.metadata.id))
				.leftJoin(schema.episodes, eq(schema.mediaFiles.episodeId, schema.episodes.id))
				.leftJoin(schema.seasons, eq(schema.episodes.seasonId, schema.seasons.id))
				.where(where)
				.orderBy(order)
				.limit(query.limit)
				.offset(query.offset),
			countQuery.where(where),
		]);

		return { data: rows, total: totals[0]?.total ?? 0 };
	}

	const needsMetadataJoin = Boolean(query.type) || hasSearch || sortBy === "title";
	let pageQuery = client.select(profilePageCoreColumns).from(schema.downloads).$dynamic();
	pageQuery = pageQuery.leftJoin(schema.mediaFiles, eq(schema.downloads.mediaFileId, schema.mediaFiles.id));
	if (needsMetadataJoin) pageQuery = pageQuery.leftJoin(schema.metadata, eq(schema.mediaFiles.metadataId, schema.metadata.id));
	if (hasSearch) pageQuery = pageQuery.leftJoin(schema.episodes, eq(schema.mediaFiles.episodeId, schema.episodes.id));

	const [rows, totals] = await Promise.all([
		pageQuery.where(where).orderBy(order).limit(query.limit).offset(query.offset),
		countQuery.where(where),
	]);

	return { data: rows, total: totals[0]?.total ?? 0 };
}
