import type {
	CursorPaginationQuery,
	FieldsConfig,
	FieldsQuery,
	MetadataImageKind,
	MetadataSorting,
	MetadataWithRelation,
	PaginatedResponse,
	PaginationQuery,
	ProviderEntityType,
	SelectFields,
} from "@reelvault/sdk/common";
import { and, asc, desc, eq, gt, inArray, isNotNull, or, type SQL, sql } from "drizzle-orm";
import { systemSettingsStore } from "@/config/system-settings.store";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import type { KeysetCursor } from "@/integrations/drizzle-orm/query/keyset/keyset-cursor.utils";
import { createPageResponse } from "@/integrations/drizzle-orm/query/pagination.utils";
import { applyFields, type ParsedFieldsConfig, parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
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
import {
	buildCollectionOrderBy,
	buildContentRatingPolicyFilter,
	buildWatchedStatusFilter,
	type ContentRatingPolicyFilter,
	type MetadataRepositoryFilters,
	metadataQueryMap,
} from "@/repositories/catalog/metadata-filters.utils";
import { loadRelations, withRelations } from "@/repositories/catalog/metadata-relations/metadata-relations.repository";
import { loadMergedDetailRow } from "@/repositories/catalog/metadata-relations/relations.loader";
import { type NewContentFieldSelection, newContentFieldSelection, withNewContentFields } from "@/repositories/catalog/new-content.mapper";
import { defineFindByIdForRead } from "@/repositories/shared/find-by-id-for-read.utils";
import { toMap } from "@/utils/array/array.utils";
import { assertPaginationMode } from "@/utils/http/pagination.utils";
import { groupOrderBy, type MetadataGroupBy, readOptionalGroups } from "./grouping.reader";
import { cursorFromRowFor, cursorRequiredFields, keysetPageResponse, type MetadataPage, resolvePageMode } from "./keyset-page.utils";
import { type MoreLikeThisSource, getMoreLikeThis as recommendMoreLikeThis } from "./metadata-recommendations.reader";
import {
	logger,
	type MetadataRootRow,
	type MetadataSelectArgs,
	type metadataColumns,
	metadataTable,
	preparedFindRootsById,
} from "./metadata-tables.utils";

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

/** The new-content badge reads these columns from the raw row, so every page loads them whatever the caller projects. */
const NEW_CONTENT_SOURCE_COLUMNS: Array<keyof typeof metadataColumns> = ["type", "createdAt", "latestMediaCreatedAt"];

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
		required: ["id", ...NEW_CONTENT_SOURCE_COLUMNS, ...(requiredFields ?? [])],
		where,
		orderBy,
		limit,
		offset,
		tx,
	});
}

export async function findMany<F extends string>(args: MetadataSelectArgs<F>): Promise<Array<SelectFields<MetadataWithRelation, F>>> {
	return await hydrateRows(await selectMetadata(args), args.fields, args.tx, args.relations, args.badgeSelection);
}

export async function findManyWithCursor<F extends string>(
	args: MetadataSelectArgs<F>,
	makeCursor: (row: typeof schema.metadata.$inferSelect) => KeysetCursor = (row) => ({ createdAt: row.createdAt.getTime(), id: row.id }),
	/** Rows returned to the caller; the extra lookahead row must not become the cursor. */
	pageLimit?: number,
): Promise<{ data: Array<SelectFields<MetadataWithRelation, F>>; cursor?: KeysetCursor; hasMore: boolean }> {
	const data = await selectMetadata(args);
	const pageSize = pageLimit ?? args.limit;
	const cursorRow = data[Math.min(pageSize ?? data.length, data.length) - 1];
	// Slice before hydration: the lookahead row only proves another page exists.
	const pageRows = pageSize === undefined ? data : data.slice(0, pageSize);

	return {
		data: await hydrateRows(pageRows, args.fields, args.tx, args.relations, args.badgeSelection),
		hasMore: data.length > pageRows.length,
		...(cursorRow ? { cursor: makeCursor(cursorRow) } : {}),
	};
}

/** Loads the relation graph for a page of metadata rows and applies the field selection. */
async function hydrateRows<F extends string>(
	data: Array<typeof schema.metadata.$inferSelect>,
	fields?: FieldsConfig<F>,
	tx?: DatabaseTransaction,
	relationNames?: ReadonlySet<string>,
	badgeSelection: NewContentFieldSelection | undefined = newContentFieldSelection(),
): Promise<Array<SelectFields<MetadataWithRelation, F>>> {
	const relations = await loadRelations(
		data.map((metadata) => metadata.id),
		tx,
		fields,
		relationNames,
	);
	const [windowDays, nowMs] = [systemSettingsStore.get("catalog.newContentWindowDays"), Date.now()];

	return data.map((item) =>
		withNewContentFields(applyFields(withRelations(item, relations.get(item.id)), fields), item, windowDays, nowMs, badgeSelection),
	);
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
		/** Narrows the `images` relation to these kinds; every kind when absent. */
		imageTypes?: readonly MetadataImageKind[] | undefined;
		/**
		 * Relations to load on the no-fields batched path; absent loads the default set.
		 * An explicit `fields` projection ignores it, so the fields path is untouched.
		 */
		relations?: ReadonlySet<string> | undefined;
	};

interface OrderByOptions {
	usesCreatedAtCursorOrder: boolean;
	sorting: MetadataSorting | undefined;
	collectionIds: string | undefined;
	unwatchedProfileId: string | undefined;
	groupOrder: SQL | undefined;
}

/** ORDER BY for offset and cursor pages; both share the keyset order for createdAt. */
function resolveOrderBy({
	usesCreatedAtCursorOrder,
	sorting,
	collectionIds,
	unwatchedProfileId,
	groupOrder,
}: OrderByOptions): SQL | undefined {
	let ordered: SQL | undefined;
	if (usesCreatedAtCursorOrder) {
		ordered = sql`${desc(schema.metadata.createdAt)}, ${desc(schema.metadata.id)}`;
	} else if (sorting?.sortBy === "collectionOrder") {
		ordered = buildCollectionOrderBy(collectionIds, sorting.sortOrder ?? "asc");
	} else {
		const baseOrderBy = buildOrderBy(sorting, metadataQueryMap.orderBy, metadataQueryMap.defaults);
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

/** List-only options that shape ordering: grouping, folder order and unwatched-first. */
interface ListOptions {
	groupBy: MetadataGroupBy;
	groupOrder: SQL | undefined;
	unwatchedProfileId: string | undefined;
	hasCustomOrder: boolean;
}

function resolveListOptions(query: MetadataListQuery | undefined, filters: MetadataRepositoryFilters | undefined): ListOptions {
	const groupBy = query?.groupBy ?? "none";
	const groupOrder = groupOrderBy(groupBy, query?.foldersFirst === true);
	const unwatchedProfileId = query?.unwatchedFirst === true ? filters?.viewerProfileId : undefined;

	return { groupBy, groupOrder, unwatchedProfileId, hasCustomOrder: unwatchedProfileId !== undefined || groupOrder !== undefined };
}
export async function findPage<F extends string>(
	query?: MetadataListQuery<F>,
): Promise<MetadataPage<SelectFields<MetadataWithRelation, F>>> {
	assertPaginationMode(query ?? {});

	const {
		pagination,
		fields: parsedFields,
		sorting,
		filters: rawFilters,
	} = parseWithFilters<F, MetadataRepositoryFilters, MetadataSorting>(query);
	const fields: FieldsConfig<F> = query?.imageTypes ? { ...parsedFields, imageTypes: query.imageTypes } : parsedFields;
	// Only the no-fields batched path honors the caller's relation gate; an
	// explicit projection loads exactly what its fields name, as before.
	const relations = fields.fields.length > 0 ? undefined : query?.relations;
	const filters = applyGenreMode(rawFilters);
	const publicWhere = buildWhereConditions(filters, metadataQueryMap.filters);
	const ratingWhere = filters?.contentRatingPolicy ? buildContentRatingPolicyFilter(filters.contentRatingPolicy) : undefined;
	const where = combineFilters([publicWhere, ratingWhere]);
	const recentSort = sorting?.sortBy === "recentlyAdded" || sorting?.sortBy === "addedAt";
	// Keyset cursor serves title/sortTitle (both directions) and descending
	// createdAt. A page-numbered request without a cursor still uses offset
	// paging, otherwise page 2 and later would keep repeating the first page.
	const recentWhere = recentSort ? and(where, sql`${schema.metadata.type} IN ('movie', 'tv_show')`) : where;
	const { groupBy, groupOrder, unwatchedProfileId, hasCustomOrder } = resolveListOptions(query, filters);
	const page = resolvePageMode(query, sorting, hasCustomOrder, recentWhere, pagination);

	const orderBy = resolveOrderBy({
		usesCreatedAtCursorOrder: page.kind === "keyset" && page.mode.sort === "createdAt",
		sorting,
		collectionIds: filters?.collectionIds,
		unwatchedProfileId,
		groupOrder,
	});

	// Badges are computed from these two columns for every page row, even when
	// the caller projects a narrow field list; the DTO gets ISO `latestMediaCreatedAt`.
	const requiredFields: Array<keyof typeof metadataColumns> = [
		"createdAt",
		"latestMediaCreatedAt",
		...cursorRequiredFields(page.kind === "keyset" ? page.mode : undefined),
	];
	const countPromise = cachedCount("metadata", filterSignature(filters, COUNT_FILTER_KEYS), () => metadataTable.count({ where }));
	const groupsPromise = readOptionalGroups(where, groupBy);

	if (page.kind === "keyset") {
		const keysetArgs = {
			where: page.where,
			orderBy,
			// One extra row makes hasMore and nextCursor exact on a full final page.
			limit: pagination.limit + 1,
			offset: 0,
			requiredFields,
			fields,
			relations,
		};
		const [total, keysetResult, groups] = await Promise.all([
			countPromise,
			findManyWithCursor(keysetArgs, cursorFromRowFor(page.mode), pagination.limit),
			groupsPromise,
		]);

		return keysetPageResponse({ total, pagination, groups, keysetResult, mode: page.mode });
	}

	const [total, data, groups] = await Promise.all([
		countPromise,
		findMany({ where: page.where, orderBy, limit: pagination.limit, offset: pagination.offset, requiredFields, fields, relations }),
		groupsPromise,
	]);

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
	// The refresh columns ride along in the same root select: the refresh diffs
	// provider values against this snapshot instead of re-reading the row.
	return await findById({
		primaryId: metadataId,
		fields: parseFields({
			fields:
				"id,type,primaryProviderId,providers,title,originalTitle,overview,tagline,releaseDate,status,budget,revenue,popularity,hasMissingTranslation",
		}),
	});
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

/**
 * Metadata rows for a set of ids. Without `fields` the default relations load
 * (images, genres, rating); with `fields` only the requested projection loads
 * and the rows come back already projected, so callers that pass fields must
 * not expect unrequested columns or relations — except `requiredFields`, root
 * columns added to an explicit projection so the caller can read them before
 * projecting the cards itself. `relations` gates which relations load at all.
 */
export async function findManyByIdsWithRelations(
	metadataIds: readonly string[],
	tx?: DatabaseTransaction,
	options?: Pick<MetadataSelectArgs<string>, "fields" | "requiredFields" | "relations"> & {
		imageTypes?: readonly MetadataImageKind[] | undefined;
	},
): Promise<MetadataWithRelation[]> {
	if (metadataIds.length === 0) return [];

	let fields: ParsedFieldsConfig | undefined;
	if (options?.fields) {
		fields = options.imageTypes ? { ...options.fields, imageTypes: options.imageTypes } : options.fields;
	} else if (options?.imageTypes) {
		fields = { fields: [], relations: {}, imageTypes: options.imageTypes };
	}

	const requiredFields = options?.requiredFields;
	if (requiredFields?.length && fields?.fields.length) {
		const missing = requiredFields.filter((field) => !fields?.fields.includes(field));
		if (missing.length > 0) {
			// A parsed config shares its mask with the parse cache, so the augmented projection drops it and rebuilds its own.
			const { _mask: _droppedMask, _fieldSet: _droppedFieldSet, ...base } = fields;
			fields = { ...base, fields: [...fields.fields, ...missing] };
		}
	}

	const badgeSelection = newContentFieldSelection(fields);

	return await mapChunked([...metadataIds], (idChunk) =>
		findMany({ where: inArray(schema.metadata.id, idChunk), tx, fields, requiredFields, relations: options?.relations, badgeSelection }),
	);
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
				fileCount: sql<number>`count(${schema.mediaFiles.id})`.mapWith(Number),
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

/**
 * Projected probe of metadata rows by (provider, externalId) pairs in one
 * statement — the sidecar lookup's shape. Pairs stay paired (never a
 * name-list × id-list cross product) and no media-file aggregate is computed:
 * callers consume only the four projected metadata columns.
 */
export async function findByProviderExternalIdPairs({
	entityType,
	pairs,
}: {
	entityType: ProviderEntityType;
	pairs: ReadonlyArray<{ providerName: string; externalId: string }>;
}): Promise<
	Array<{ providerName: string; externalId: string; metadataId: string; stableKey: string; title: string; releaseDate: string }>
> {
	const seen = new Set<string>();
	const uniquePairs = pairs.filter((pair) => {
		if (pair.externalId.trim().length === 0) return false;
		const key = `${pair.providerName}\u0000${pair.externalId}`;
		if (seen.has(key)) return false;
		seen.add(key);

		return true;
	});
	if (uniquePairs.length === 0) return [];

	const pairConditions = uniquePairs.map((pair) =>
		and(eq(schema.providers.name, pair.providerName), eq(schema.providers.externalId, pair.externalId)),
	);
	const [firstPairCondition] = pairConditions;
	const pairCondition = pairConditions.length === 1 ? firstPairCondition : or(...pairConditions);

	return await databaseFactory
		.getClient()
		.select({
			providerName: schema.providers.name,
			externalId: schema.providers.externalId,
			metadataId: schema.metadata.id,
			stableKey: schema.metadata.stableKey,
			title: schema.metadata.title,
			releaseDate: schema.metadata.releaseDate,
		})
		.from(schema.providers)
		.innerJoin(schema.metadataProviders, eq(schema.metadataProviders.providerId, schema.providers.id))
		.innerJoin(schema.metadata, eq(schema.metadataProviders.metadataId, schema.metadata.id))
		.where(and(eq(schema.providers.entityType, entityType), pairCondition));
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
	query?: PaginationQuery & FieldsQuery<F> & { imageTypes?: readonly MetadataImageKind[] | undefined },
	source?: MoreLikeThisSource,
	contentRatingPolicy?: ContentRatingPolicyFilter,
): Promise<PaginatedResponse<SelectFields<MetadataWithRelation, F>>> {
	const { pagination, fields: parsedFields } = parseStandardQuery(query);
	const fields: FieldsConfig<F> = query?.imageTypes ? { ...parsedFields, imageTypes: query.imageTypes } : parsedFields;
	const { total, data } = await getMoreLikeThis({
		metadataId,
		source,
		contentRatingPolicy,
		limit: pagination.limit,
		offset: pagination.offset,
		fields,
	});

	return createPageResponse({ total, pagination, data });
}

/** Loads the relation graph of one title and applies the field selection. */
async function hydrateOne<F extends string>(
	metadata: typeof schema.metadata.$inferSelect,
	fields: FieldsConfig<F> | undefined,
	tx: DatabaseTransaction | undefined,
): Promise<SelectFields<MetadataWithRelation, F>> {
	const relations = await loadRelations([metadata.id], tx, fields, undefined, true);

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
	const t = schema.metadata;
	const ranked = await client
		.select({ id: t.id })
		.from(t)
		.where(and(eq(t.type, type), sql`${t.type} IN ('movie', 'tv_show')`, isNotNull(t.latestMediaCreatedAt)))
		.orderBy(desc(t.latestMediaCreatedAt), desc(t.id))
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
	const [days, now] = [systemSettingsStore.get("catalog.newContentWindowDays"), Date.now()];

	for (const [index, type] of types.entries()) {
		const group = idGroups[index] ?? [];
		result.set(
			type,
			group.flatMap((id) => {
				const row = rowsById.get(id);

				return row ? [withNewContentFields(withRelations(row, relations.get(id)), row, days, now)] : [];
			}),
		);
	}

	return result;
}

export async function getMoreLikeThis<F extends string>(args: {
	metadataId: string;
	source?: MoreLikeThisSource | undefined;
	contentRatingPolicy?: ContentRatingPolicyFilter | undefined;
	fields?: FieldsConfig<F> | undefined;
	limit: number;
	offset: number;
	tx?: DatabaseTransaction | undefined;
}): Promise<{ total: number; data: Array<SelectFields<MetadataWithRelation, F>> }> {
	return await recommendMoreLikeThis({ logger, findMany: (p) => findMany(p) }, args);
}
