import type {
	CursorPaginationQuery,
	FieldsConfig,
	FieldsQuery,
	MetadataSorting,
	MetadataWithRelation,
	PaginatedResponse,
	PaginationConfig,
	PaginationQuery,
	ProviderEntityType,
	SelectFields,
} from "@reelvault/sdk/common";
import { and, asc, desc, eq, gt, inArray, isNotNull, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { systemSettingsStore } from "@/config/system-settings.store";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import {
	decodeCursorForMode,
	encodeCursorForMode,
	type KeysetCursor,
	type KeysetMode,
	keysetExpressionRowValueWhere,
	keysetRowValueWhere,
	keysetWhere,
} from "@/integrations/drizzle-orm/query/keyset/keyset-cursor.utils";
import { createPageResponse } from "@/integrations/drizzle-orm/query/pagination.utils";
import { applyFields, parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { combineFilters } from "@/integrations/drizzle-orm/query/parsing/filtering.parser";
import {
	buildOrderBy,
	buildWhereConditions,
	parseStandardQuery,
	parseWithFilters,
	resolveSortOrder,
} from "@/integrations/drizzle-orm/query/parsing/query.parser";
import { withTiebreaker } from "@/integrations/drizzle-orm/query/parsing/sorting.parser";
import type { PrimaryIdReadParams } from "@/integrations/drizzle-orm/query/primary-id.reader";
import { mapChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";
import { selectManyWithFields } from "@/integrations/drizzle-orm/query/table-access/field-projection.utils";
import { cachedCount, filterSignature } from "@/integrations/drizzle-orm/query/table-access/row-count.cache";
import { findFirstProviderLinkFor } from "@/integrations/drizzle-orm/utils/provider-link.reader";
import { defineFindByIdForRead } from "@/repositories/find-by-id-for-read.utils";
import { type CatalogGroup, groupOrderBy, type MetadataGroupBy, readOptionalGroups } from "@/repositories/metadata/grouping.reader";
import { withNewContentFields } from "@/repositories/metadata/new-content.mapper";
import {
	buildCollectionOrderBy,
	buildContentRatingPolicyFilter,
	buildWatchedStatusFilter,
	lastWatchedAtSql,
	type MetadataRepositoryFilters,
	metadataQueryMap,
	titleMatchFilter,
} from "@/repositories/metadata-filters.utils";
import { type MoreLikeThisSource, getMoreLikeThis as recommendMoreLikeThis } from "@/repositories/metadata-recommendations.reader";
import { loadMergedDetailRow } from "@/repositories/metadata-relations/relations.loader";
import { loadRelations, withRelations } from "@/repositories/metadata-relations.repository";
import { toMap } from "@/utils/array.utils";
import { assertPaginationMode } from "@/utils/pagination.utils";

import {
	logger,
	type MetadataRootRow,
	type MetadataSelectArgs,
	type metadataColumns,
	metadataTable,
	preparedFindRootsById,
} from "./shared.utils";

/** Counts must vary with the server-derived policy, which is not a public filter. */
const COUNT_FILTER_KEYS = { ...metadataQueryMap.filters, contentRatingPolicy: true };

/** The host-owned content rating of one title; `undefined` when the id is gone. */
export async function findContentRating(metadataId: string): Promise<string | null | undefined> {
	const [row] = await databaseFactory
		.getClient()
		.select({ contentRating: schema.metadata.contentRating })
		.from(schema.metadata)
		.where(eq(schema.metadata.id, metadataId))
		.limit(1);

	return row?.contentRating;
}

/** Distinct non-empty `status` values in the catalog, sorted, for the status filter. */
export async function findDistinctStatuses(): Promise<string[]> {
	const rows = await databaseFactory
		.getClient()
		.selectDistinct({ status: schema.metadata.status })
		.from(schema.metadata)
		.where(sql`${schema.metadata.status} IS NOT NULL AND ${schema.metadata.status} <> ''`)
		.orderBy(asc(schema.metadata.status));

	return rows.flatMap((row) => (row.status ? [row.status] : []));
}

/** Keyset page of ids — lets "refresh all" stream the catalog instead of loading every id at once. */
export async function findIdsPage(afterId: string | undefined, limit: number, tx?: DatabaseTransaction): Promise<Array<{ id: string }>> {
	return await databaseFactory
		.getClient({ tx })
		.select({ id: schema.metadata.id })
		.from(schema.metadata)
		.where(afterId ? gt(schema.metadata.id, afterId) : undefined)
		.orderBy(asc(schema.metadata.id))
		.limit(limit);
}

function selectMetadata<F extends string>(args: MetadataSelectArgs<F>): Promise<Array<typeof schema.metadata.$inferSelect>>;

async function selectMetadata({
	fields,
	where,
	orderBy,
	limit,
	offset,
	requiredFields,
	tx,
}: MetadataSelectArgs<string>): Promise<unknown[]> {
	// `id` is always required; `createdAt` is added by cursor-mode callers so
	// the keyset cursor can be built from the projected row.
	return await selectManyWithFields(metadataTable, {
		fields,
		required: ["id", ...(requiredFields ?? [])],
		where,
		orderBy,
		limit,
		offset,
		tx,
	});
}

export async function findMany<F extends string>({
	fields,
	where,
	orderBy,
	limit,
	offset,
	requiredFields,
	tx,
}: MetadataSelectArgs<F>): Promise<Array<SelectFields<MetadataWithRelation, F>>> {
	const data = await selectMetadata({ fields, where, orderBy, limit, offset, requiredFields, tx });

	return await hydrateRows(data, fields, tx);
}

export async function findManyWithCursor<F extends string>(
	args: MetadataSelectArgs<F>,
	makeCursor: (row: typeof schema.metadata.$inferSelect) => KeysetCursor = (row) => ({ createdAt: row.createdAt.getTime(), id: row.id }),
	/** Rows returned to the caller; the extra lookahead row must not become the cursor. */
	pageLimit?: number,
): Promise<{ data: Array<SelectFields<MetadataWithRelation, F>>; cursor?: KeysetCursor }> {
	const data = await selectMetadata(args);
	const cursorRow = data[Math.min(pageLimit ?? args.limit ?? data.length, data.length) - 1];

	return {
		data: await hydrateRows(data, args.fields, args.tx),
		...(cursorRow ? { cursor: makeCursor(cursorRow) } : {}),
	};
}

/** Loads the relation graph for a page of metadata rows and applies the field selection. */
async function hydrateRows<F extends string>(
	data: Array<typeof schema.metadata.$inferSelect>,
	fields?: FieldsConfig<F>,
	tx?: DatabaseTransaction,
): Promise<Array<SelectFields<MetadataWithRelation, F>>> {
	const relations = await loadRelations(
		data.map((metadata) => metadata.id),
		tx,
		fields,
	);
	const windowDays = systemSettingsStore.get("catalog.newContentWindowDays");

	return data.map((item) => {
		const row = applyFields(withRelations(item, relations.get(item.id)), fields);

		return withNewContentFields(row, item, windowDays);
	});
}

/** True when the effective ordering is the descending createdAt keyset the cursor serves. */
function usesCreatedAtCursorOrdering(
	query: (CursorPaginationQuery & MetadataSorting) | undefined,
	sorting: MetadataSorting | undefined,
): boolean {
	const createdAtOrder = sorting?.sortBy === "createdAt" || (!sorting?.sortBy && query?.cursor !== undefined);

	return createdAtOrder && (sorting?.sortOrder === "desc" || !sorting?.sortOrder);
}

/**
 * `genreMode` only modifies `genreIds`, but the generic where builder treats
 * every key independently. Encode the mode into the value before building the
 * where so `genreMode=all` cannot add an independent condition of its own.
 */
export function applyGenreMode(filters: MetadataRepositoryFilters | undefined): MetadataRepositoryFilters | undefined {
	if (filters?.genreMode !== "all" || typeof filters.genreIds !== "string") return filters;

	return { ...filters, genreIds: { ids: filters.genreIds, mode: "all" }, genreMode: undefined };
}

/** List-only view options; none of them is a filter, so they never reach the where builder. */
export type MetadataListQuery<F extends string = string> = CursorPaginationQuery &
	FieldsQuery<F> &
	MetadataRepositoryFilters &
	MetadataSorting & {
		unwatchedFirst?: boolean | undefined;
		groupBy?: MetadataGroupBy | undefined;
		foldersFirst?: boolean | undefined;
	};

export type MetadataPage<T> = PaginatedResponse<T> & { groups?: CatalogGroup[] };

interface OrderByOptions {
	usesCreatedAtCursorOrder: boolean;
	sorting: MetadataSorting | undefined;
	collectionIds: string | undefined;
	viewerProfileId: string | undefined;
	unwatchedProfileId: string | undefined;
	groupOrder: SQL | undefined;
}

/** ORDER BY for offset and cursor pages; both share the keyset order for createdAt. */
function resolveOrderBy({
	usesCreatedAtCursorOrder,
	sorting,
	collectionIds,
	viewerProfileId,
	unwatchedProfileId,
	groupOrder,
}: OrderByOptions): SQL | undefined {
	let ordered: SQL | undefined;
	if (usesCreatedAtCursorOrder) {
		ordered = sql`${desc(schema.metadata.createdAt)}, ${desc(schema.metadata.id)}`;
	} else if (sorting?.sortBy === "collectionOrder") {
		ordered = buildCollectionOrderBy(collectionIds, sorting.sortOrder ?? "asc");
	} else {
		let orderMap = metadataQueryMap.orderBy;
		if (viewerProfileId) orderMap = { ...metadataQueryMap.orderBy, lastWatchedAt: lastWatchedAtSql(viewerProfileId) };

		const baseOrderBy = buildOrderBy(sorting, orderMap, metadataQueryMap.defaults);
		// Tiebreaker keeps offset pagination deterministic for non-unique keys.
		if (baseOrderBy) ordered = withTiebreaker(baseOrderBy, schema.metadata.id, resolveSortOrder(sorting, metadataQueryMap.defaults));
	}
	if (!ordered) return undefined;

	const prefixes: SQL[] = [];
	if (groupOrder) prefixes.push(groupOrder);
	if (unwatchedProfileId) {
		const unwatched = buildWatchedStatusFilter({ profileId: unwatchedProfileId, status: "unwatched" });
		if (unwatched) prefixes.push(sql`case when ${unwatched} then 0 else 1 end`);
	}

	return prefixes.length > 0 ? sql`${sql.join(prefixes, sql`, `)}, ${ordered}` : ordered;
}

/** The same expressions the ORDER BY uses, so the seek key matches the sort key exactly. */
function keysetSortColumn(sort: "title" | "sortTitle"): SQLWrapper {
	return sort === "sortTitle" ? metadataQueryMap.orderBy.sortTitle : metadataQueryMap.orderBy.title;
}

/**
 * Which orderings can seek. Title and sortTitle work in both directions; the
 * legacy createdAt cursor stays descending-only. Grouping, folder order and
 * unwatched-first all prepend a sort term the cursor cannot encode.
 */
function resolveKeysetMode(
	query: (CursorPaginationQuery & MetadataSorting) | undefined,
	sorting: MetadataSorting | undefined,
	hasCustomOrder: boolean,
): KeysetMode | undefined {
	if (hasCustomOrder) return undefined;

	const sortBy = sorting?.sortBy;
	if (sortBy === "title" || sortBy === "sortTitle") {
		return { sort: sortBy, order: resolveSortOrder(sorting, metadataQueryMap.defaults) };
	}
	if (usesCreatedAtCursorOrdering(query, sorting)) return { sort: "createdAt", order: "desc" };

	return undefined;
}

function keysetWhereFor(mode: KeysetMode, cursor: KeysetCursor): SQL | undefined {
	if ("createdAt" in cursor) return keysetWhere(schema.metadata.createdAt, schema.metadata.id, cursor);

	const sortColumn = mode.sort === "createdAt" ? schema.metadata.title : keysetSortColumn(mode.sort);
	if (mode.sort === "sortTitle") {
		// The sortTitle index is on a COALESCE expression; SQLite needs the
		// boundary term to seek it, the row value keeps the id tiebreaker exact.
		return keysetExpressionRowValueWhere(sortColumn, schema.metadata.id, cursor, mode.order);
	}

	return keysetRowValueWhere(sortColumn, schema.metadata.id, cursor, mode.order);
}

function cursorFromRowFor(mode: KeysetMode): (row: typeof schema.metadata.$inferSelect) => KeysetCursor {
	if (mode.sort === "createdAt") return (row) => ({ createdAt: row.createdAt.getTime(), id: row.id });

	return (row) => ({ sortValue: mode.sort === "sortTitle" ? (row.sortTitle ?? row.title) : row.title, id: row.id });
}

/** Columns needed to build the next cursor, on top of the badge columns every page needs. */
function cursorRequiredFields(mode: KeysetMode | undefined): Array<keyof typeof metadataColumns> {
	if (mode?.sort === "sortTitle") return ["sortTitle", "title"];
	if (mode?.sort === "title") return ["title"];

	return [];
}

function keysetPageResponse<F extends string>({
	total,
	pagination,
	groups,
	keysetResult,
	mode,
}: {
	total: number;
	pagination: PaginationConfig;
	groups: CatalogGroup[] | undefined;
	keysetResult: { data: Array<SelectFields<MetadataWithRelation, F>>; cursor?: KeysetCursor };
	mode: KeysetMode;
}): MetadataPage<SelectFields<MetadataWithRelation, F>> {
	const hasMore = keysetResult.data.length > pagination.limit;
	const data = hasMore ? keysetResult.data.slice(0, pagination.limit) : keysetResult.data;
	const response: MetadataPage<SelectFields<MetadataWithRelation, F>> = {
		...createPageResponse({
			total,
			pagination: { ...pagination, page: 1, offset: 0 },
			data,
		}),
		...(groups ? { groups } : {}),
		hasMore,
	};
	if (!(hasMore && keysetResult.cursor)) return response;

	return { ...response, nextCursor: encodeCursorForMode(mode, keysetResult.cursor) };
}

export async function findPage<F extends string>(
	query?: MetadataListQuery<F>,
): Promise<MetadataPage<SelectFields<MetadataWithRelation, F>>> {
	assertPaginationMode(query ?? {});

	const { pagination, fields, sorting, filters: rawFilters } = parseWithFilters<F, MetadataRepositoryFilters, MetadataSorting>(query);
	const filters = applyGenreMode(rawFilters);
	const publicWhere = buildWhereConditions(filters, metadataQueryMap.filters);
	const ratingWhere = filters?.contentRatingPolicy ? buildContentRatingPolicyFilter(filters.contentRatingPolicy) : undefined;
	const where = combineFilters([publicWhere, ratingWhere]);
	// Keyset cursor serves title/sortTitle (both directions) and descending
	// createdAt. A page-numbered request without a cursor still uses offset
	// paging, otherwise page 2 and later would keep repeating the first page.
	const groupBy = query?.groupBy ?? "none";
	const foldersFirst = query?.foldersFirst === true;
	const groupOrder = groupOrderBy(groupBy, foldersFirst);
	const unwatchedProfileId = query?.unwatchedFirst === true ? filters?.viewerProfileId : undefined;
	const hasCustomOrder = unwatchedProfileId !== undefined || groupOrder !== undefined;
	const keysetMode = resolveKeysetMode(query, sorting, hasCustomOrder);
	const cursorMode = keysetMode !== undefined && (query?.cursor !== undefined || pagination.page <= 1);
	const usesCreatedAtCursorOrder = keysetMode?.sort === "createdAt";

	const cursor = decodeCursorForMode(
		query?.cursor,
		cursorMode,
		keysetMode ?? { sort: "createdAt", order: "desc" },
		"Pagination cursor requires a keyset sorting",
	);
	const cursorWhere = cursor && keysetMode ? keysetWhereFor(keysetMode, cursor) : undefined;
	let combinedWhere = where;
	if (cursorWhere) {
		combinedWhere = where ? and(where, cursorWhere) : cursorWhere;
	}

	const orderBy = resolveOrderBy({
		usesCreatedAtCursorOrder,
		sorting,
		collectionIds: filters?.collectionIds,
		viewerProfileId: filters?.viewerProfileId,
		unwatchedProfileId,
		groupOrder,
	});

	// Badges are computed from these two columns for every page row, even when
	// the caller projects a narrow field list; the DTO gets ISO `latestMediaCreatedAt`.
	const requiredFields: Array<keyof typeof metadataColumns> = ["createdAt", "latestMediaCreatedAt", ...cursorRequiredFields(keysetMode)];
	const findManyArgs = {
		where: combinedWhere,
		orderBy,
		// One extra row makes hasMore and nextCursor exact on a full final page.
		limit: cursorMode ? pagination.limit + 1 : pagination.limit,
		offset: cursorMode ? 0 : pagination.offset,
		requiredFields,
		fields,
	};
	const countPromise = cachedCount("metadata", filterSignature(filters, COUNT_FILTER_KEYS), () => metadataTable.count({ where }));
	const groupsPromise = readOptionalGroups(where, groupBy);

	if (keysetMode !== undefined && cursorMode) {
		const [total, keysetResult, groups] = await Promise.all([
			countPromise,
			findManyWithCursor(findManyArgs, cursorFromRowFor(keysetMode), pagination.limit),
			groupsPromise,
		]);

		return keysetPageResponse({ total, pagination, groups, keysetResult, mode: keysetMode });
	}

	const [total, data, groups] = await Promise.all([countPromise, findMany(findManyArgs), groupsPromise]);

	return {
		...createPageResponse({
			total,
			pagination,
			data,
		}),
		...(groups ? { groups } : {}),
	};
}

export const findByIdForRead = defineFindByIdForRead<MetadataWithRelation>((params) => findById(params));

export async function findProviderDetails(metadataId: string) {
	return await findById({ primaryId: metadataId, fields: parseFields({ fields: "id,type,primaryProviderId,providers" }) });
}

/**
 * Full flat metadata row with zero relation queries. findByIdForRead without
 * fields runs the detail-page relation load (collections/companies/genres/
 * keywords/cast/crew/images/ratings/providers/lockedFields) — callers that
 * only ship the root row (e.g. the playback view) must use this instead.
 */
export async function findRootsById(metadataId: string): Promise<typeof schema.metadata.$inferSelect | undefined> {
	const [row] = await preparedFindRootsById(databaseFactory.getClient()).execute({ id: metadataId });

	return row;
}

/** Which of the given ids exist in the catalog; a lightweight check for batch writes. */
export async function findExistingIds(metadataIds: readonly string[]): Promise<Set<string>> {
	return await metadataTable.findExistingIds(metadataIds);
}

/** Full metadata rows with default relations (images, genres, rating) for a set of ids. */
export async function findManyByIdsWithRelations(
	metadataIds: readonly string[],
	tx?: DatabaseTransaction,
): Promise<MetadataWithRelation[]> {
	if (metadataIds.length === 0) return [];

	return await mapChunked([...metadataIds], (idChunk) => findMany({ where: inArray(schema.metadata.id, idChunk), tx }));
}

/** Local existence probe by exact title (or original title) and type. */
export async function findByTitleAndType(type: "movie" | "tv_show", title: string) {
	return await findFirst({
		where: and(eq(schema.metadata.type, type), titleMatchFilter(title, "exact")),
		fields: parseFields({ fields: "id,title,releaseDate,stableKey" }),
	});
}

/** First provider link (external id + provider name) for a metadata row. */
export async function findFirstProviderLink(metadataId: string): Promise<{ externalId: string; name: string } | undefined> {
	return await findFirstProviderLinkFor(schema.metadataProviders, schema.metadataProviders.metadataId, metadataId);
}

/**
 * Batch lookup of metadata rows by one provider's external ids, with a media
 * file count per title — feeds plugin availability checks in a single query
 * instead of N lookups. Chunked because SQLite is synchronous and `inArray`
 * lists are unbounded.
 */
export async function findByProviderExternalIds({
	providerName,
	entityType,
	externalIds,
}: {
	providerName: string;
	entityType: ProviderEntityType;
	externalIds: readonly string[];
}): Promise<Array<{ externalId: string; metadata: MetadataRootRow; fileCount: number }>> {
	const ids = [...new Set(externalIds.filter((id) => id.trim().length > 0))];
	if (ids.length === 0) return [];

	return await mapChunked(ids, (idChunk) =>
		databaseFactory
			.getClient()
			.select({
				externalId: schema.providers.externalId,
				metadata: schema.metadata,
				fileCount: sql<number>`count(${schema.mediaFiles.id})`,
			})
			.from(schema.providers)
			.innerJoin(schema.metadataProviders, eq(schema.metadataProviders.providerId, schema.providers.id))
			.innerJoin(schema.metadata, eq(schema.metadataProviders.metadataId, schema.metadata.id))
			.leftJoin(schema.mediaFiles, eq(schema.mediaFiles.metadataId, schema.metadata.id))
			.where(
				and(
					eq(schema.providers.name, providerName),
					eq(schema.providers.entityType, entityType),
					inArray(schema.providers.externalId, idChunk),
				),
			)
			.groupBy(schema.providers.externalId, schema.metadata.id),
	);
}

export async function getLockedFields(metadataId: string, tx?: DatabaseTransaction): Promise<string[]> {
	const client = databaseFactory.getClient({ tx });
	const rows = await client
		.select({ field: schema.metadataLockedFields.field })
		.from(schema.metadataLockedFields)
		.where(eq(schema.metadataLockedFields.metadataId, metadataId));

	return rows.map((r) => r.field);
}

export async function findSimilarPage<F extends string>(
	metadataId: string,
	query?: PaginationQuery & FieldsQuery<F>,
	source?: MoreLikeThisSource,
): Promise<PaginatedResponse<SelectFields<MetadataWithRelation, F>>> {
	const { pagination, fields } = parseStandardQuery(query);
	const { total, data } = await getMoreLikeThis({ metadataId, source, limit: pagination.limit, offset: pagination.offset, fields });

	return createPageResponse({ total, pagination, data });
}

/** Loads the relation graph of one title and applies the field selection. */
async function hydrateOne<F extends string>(
	metadata: typeof schema.metadata.$inferSelect,
	fields: FieldsConfig<F> | undefined,
	tx: DatabaseTransaction | undefined,
): Promise<SelectFields<MetadataWithRelation, F>> {
	const relations = await loadRelations([metadata.id], tx, fields, true);

	return withNewContentFields(
		applyFields(withRelations(metadata, relations.get(metadata.id)), fields),
		metadata,
		systemSettingsStore.get("catalog.newContentWindowDays"),
	);
}

export async function findFirst<F extends string>({
	where,
	fields,
	tx,
}: {
	where?: SQL | undefined;
	fields?: FieldsConfig<F> | undefined;
	tx?: DatabaseTransaction | undefined;
}): Promise<SelectFields<MetadataWithRelation, F> | undefined> {
	const metadata = (await selectMetadata({ fields, where, limit: 1, tx }))[0];
	if (!metadata) return undefined;

	return await hydrateOne(metadata, fields, tx);
}

export async function findById<F extends string>({
	primaryId,
	fields,
	tx,
}: PrimaryIdReadParams<F>): Promise<SelectFields<MetadataWithRelation, F> | undefined> {
	// Default projection: the root row and every relation ride one prepared
	// statement instead of `SELECT *` plus the merged relation read.
	if (!fields?.fields.length) {
		const merged = loadMergedDetailRow(databaseFactory.getClient({ tx }), primaryId);
		if (!merged) return undefined;

		return withNewContentFields(
			applyFields(withRelations(merged.metadata, merged.relationData), fields),
			merged.metadata,
			systemSettingsStore.get("catalog.newContentWindowDays"),
		);
	}

	const metadata = await metadataTable.selectFirstById({ primaryId, tx });
	if (!metadata) return undefined;

	return await hydrateOne(metadata, fields, tx);
}

/**
 * Recently-added ids for one type: ranked by the latest media-file creation
 * (the correlation is served by `media_files_metadata_created_idx`) and limited
 * before the rows are fetched.
 */
async function rankRecentlyAddedIds(type: "movie" | "tv_show", limit: number): Promise<string[]> {
	const client = databaseFactory.getClient();
	// The maintained `latest_media_created_at` turns this from a correlated MAX
	// over every title (≈25 ms per type on 50k titles) into one partial-index
	// seek: the `metadata_type_latest_media_idx` index carries type, the stamp
	// and the id tiebreaker, and excludes no-file titles.
	const ranked = await client
		.select({ id: schema.metadata.id })
		.from(schema.metadata)
		.where(and(eq(schema.metadata.type, type), isNotNull(schema.metadata.latestMediaCreatedAt)))
		.orderBy(desc(schema.metadata.latestMediaCreatedAt), desc(schema.metadata.id))
		.limit(limit);

	return ranked.map((row) => row.id);
}

/**
 * Recently-added titles for several types in one pass: each type ranks its own
 * top ids, then one row read and one relation load hydrate all of them together.
 * Discover asks for movies and shows per build, so the shared reads replace two
 * full hydrations (10 → 6 statements, same order and payload).
 */
export async function findRecentlyAddedByTypes(
	types: Array<"movie" | "tv_show">,
	limit: number,
): Promise<Map<"movie" | "tv_show", MetadataWithRelation[]>> {
	const idGroups = await Promise.all(types.map(async (type) => await rankRecentlyAddedIds(type, limit)));
	const ids = [...new Set(idGroups.flat())];
	const result = new Map<"movie" | "tv_show", MetadataWithRelation[]>();
	for (const type of types) result.set(type, []);
	if (ids.length === 0) return result;

	const rowsById = toMap(await metadataTable.selectMany({ where: inArray(schema.metadata.id, ids) }), (row) => row.id);
	const relations = await loadRelations(ids);
	const windowDays = systemSettingsStore.get("catalog.newContentWindowDays");

	for (const [index, type] of types.entries()) {
		const group = idGroups[index] ?? [];
		result.set(
			type,
			group.flatMap((id) => {
				const row = rowsById.get(id);

				return row ? [withNewContentFields(withRelations(row, relations.get(id)), row, windowDays)] : [];
			}),
		);
	}

	return result;
}

export async function getMoreLikeThis<F extends string>(args: {
	metadataId: string;
	source?: MoreLikeThisSource | undefined;
	fields?: FieldsConfig<F> | undefined;
	limit: number;
	offset: number;
	tx?: DatabaseTransaction | undefined;
}): Promise<{ total: number; data: Array<SelectFields<MetadataWithRelation, F>> }> {
	return await recommendMoreLikeThis({ logger, findMany: (p) => findMany(p) }, args);
}
