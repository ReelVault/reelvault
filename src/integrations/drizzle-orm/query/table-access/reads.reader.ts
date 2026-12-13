import type {
	CursorQuery as CursorPaginationQuery,
	FieldsConfig,
	FieldsQuery,
	PaginatedResponse,
	PaginationQuery,
	SelectFields,
	SortQuery,
} from "@reelvault/sdk/common";
import { and, eq, inArray, is, type SQL, sql } from "drizzle-orm";
import { SQLiteColumn } from "drizzle-orm/sqlite-core";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import type { DatabaseTables, DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import {
	decodeListCursor,
	encodeListCursor,
	listKeysetCondition,
	missingCursorRow,
} from "@/integrations/drizzle-orm/query/keyset/list-keyset.utils";
import { createPageResponse } from "@/integrations/drizzle-orm/query/pagination.utils";
import {
	buildOrderBy,
	buildWhereConditions,
	parseWithFilters,
	type QueryMap,
	resolveSortOrder,
} from "@/integrations/drizzle-orm/query/parsing/query.parser";
import { applySorting, withTiebreaker } from "@/integrations/drizzle-orm/query/parsing/sorting.parser";
import { selectByIdWithFields } from "@/integrations/drizzle-orm/query/primary-id.reader";
import { unique } from "@/utils/array/array.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { assertPaginationMode } from "@/utils/http/pagination.utils";
import { isNotNullish, isRecord } from "@/utils/types/type.utils";
import { mapChunked } from "./chunking.utils";
import { selectManyWithFields } from "./field-projection.utils";
import { cachedCount, filterSignature } from "./row-count.cache";
import type { SelectManyParams, TableAccess, TableAccessBase, TableSelect } from "./table-access.types";

interface FindManyPageParams<F extends string> {
	where?: SQL | undefined;
	orderBy?: SQL | undefined;
	fields?: FieldsConfig<F> | undefined;
	limit?: number | undefined;
	offset?: number | undefined;
	tx?: DatabaseTransaction | undefined;
	/**
	 * Cursor pages only: `limit` raw rows are fetched (`pageLimit + 1` lookahead
	 * probe) but only `pageLimit` rows are returned. A loader that hydrates
	 * relations slices its raw rows to `pageLimit` before loading them and
	 * answers `{ rows, hasMore }`; plain loaders keep returning the raw page.
	 */
	pageLimit?: number | undefined;
}

/** A page-limit-aware loader result: the hydrated page rows plus whether another page exists. */
export interface FindManyPageResult<TRow> {
	rows: TRow[];
	hasMore: boolean;
}

type FindManyPageFn<F extends string, TRow> = (params: FindManyPageParams<F>) => Promise<TRow[] | FindManyPageResult<TRow>>;

/**
 * Paginated list over a table access with a caller-supplied page loader.
 * Repositories whose `findMany` loads relations (or applies other row
 * enrichment) pass it here so pagination shares one implementation; plain
 * reads pass the table-access `findMany` itself. `findMany` is required so the
 * page row type is inferred from the loader — the previous overload pair
 * duplicated the generic list and could not express the relation-loading
 * variant in one signature.
 */
export async function findPageWithQueryMap<
	TTable extends DatabaseTables,
	TFilters extends object,
	TSorting extends SortQuery,
	F extends string,
	TRow,
>({
	access,
	queryMap,
	query,
	findMany,
}: {
	access: TableAccess<TTable>;
	queryMap: QueryMap<TFilters, TSorting>;
	query?: (PaginationQuery & CursorPaginationQuery & FieldsQuery<F> & TFilters & TSorting) | undefined;
	findMany: FindManyPageFn<F, TRow>;
}): Promise<PaginatedResponse<TRow>> {
	const { pagination, fields, sorting, filters } = parseWithFilters<F, TFilters, TSorting>(query);
	const where = buildWhereConditions(filters, queryMap.filters);
	const cursor = query?.cursor;
	if (cursor !== undefined) {
		assertPaginationMode({ cursor, page: query?.page });

		return await findKeysetPage<TTable, TFilters, TSorting, F, TRow>({
			access,
			queryMap,
			findMany,
			cursor,
			limit: pagination.limit,
			fields,
			sorting,
			where,
			countKey: filterSignature(filters, queryMap.filters),
		});
	}
	const pageFields = withOffsetCursorKey(fields);
	const { data, total } = await findOffsetPage<TRow>({
		access,
		where,
		orderBy: buildOrderBy(sorting, queryMap.orderBy, queryMap.defaults),
		limit: pagination.limit,
		offset: pagination.offset,
		tiebreakerOrder: resolveSortOrder(sorting, queryMap.defaults),
		countKey: filterSignature(filters, queryMap.filters),
		count: () => access.count({ where }),
		findMany: async (page) => {
			const result = await findMany({ ...page, fields: pageFields });

			return Array.isArray(result) ? result : result.rows;
		},
	});
	const response = createPageResponse({ total, pagination, data });
	let nextCursor: string | undefined;
	if (response.hasMore) nextCursor = offsetPageCursor({ access, queryMap, sorting, data });
	if (pageFields !== fields) stripOffsetCursorKey(data);

	return nextCursor === undefined ? response : { ...response, nextCursor };
}

/**
 * The cursor that continues an offset page, so a client can switch to cursor paging at any page and
 * read past the offset ceiling. The last row's id was selected with the page (see withOffsetCursorKey);
 * a computed-expression sort cannot anchor a cursor, so those pages carry none.
 */
function offsetPageCursor<TTable extends DatabaseTables, TFilters extends object, TSorting extends SortQuery>({
	access,
	queryMap,
	sorting,
	data,
}: {
	access: TableAccess<TTable>;
	queryMap: QueryMap<TFilters, TSorting>;
	sorting: TSorting | undefined;
	data: unknown[];
}): string | undefined {
	if (!resolveKeysetSort(access, queryMap, sorting)) return undefined;

	const last = data.at(-1);
	return isRecord(last) && typeof last.id === "string" ? encodeListCursor(last.id) : undefined;
}

/** The plain column and direction a cursor can follow for this request, or none when the sort is a computed expression. */
function resolveKeysetSort<TTable extends DatabaseTables, TFilters extends object, TSorting extends SortQuery>(
	access: TableAccess<TTable>,
	queryMap: QueryMap<TFilters, TSorting>,
	sorting: TSorting | undefined,
): { column: SQLiteColumn; order: "asc" | "desc" } | undefined {
	const orderMap: Record<string, SQLiteColumn | SQL> = queryMap.orderBy;
	const requested = sorting?.sortBy;
	const sortBy = requested !== undefined && Object.hasOwn(orderMap, requested) ? requested : queryMap.defaults?.sortBy;
	const column = sortBy === undefined ? access.primaryKeyColumn : orderMap[sortBy];
	if (!is(column, SQLiteColumn)) return undefined;

	return { column, order: resolveSortOrder(sorting, queryMap.defaults) };
}

/** Rows are keyed by `id` in cursor mode, so a projection that left it out gets it back. */
function withCursorKey<F extends string>(fields: FieldsConfig<F>): FieldsConfig<F> {
	if (fields.fields.length === 0 || fields.fields.includes("id")) return fields;

	return { ...fields, fields: [...fields.fields, "id"] };
}

/**
 * Offset pages need the last row's `id` to mint `nextCursor`, so the id is selected with the page
 * and stripped again before returning (see stripOffsetCursorKey) instead of re-running the page
 * query at the boundary. The config is rebuilt without the caller's parsed mask/set, so loaders
 * that re-project rows through `applyFields` keep the id for the cursor read.
 */
function withOffsetCursorKey<F extends string>(fields: FieldsConfig<F>): FieldsConfig<F> {
	if (fields.fields.length === 0 || fields.fields.includes("id")) return fields;

	return {
		fields: [...fields.fields, "id"],
		relations: fields.relations,
		imageTypes: fields.imageTypes,
		__original: fields.__original,
	};
}

/** Removes the internally selected id from freshly loaded page rows, restoring the caller's projection. */
function stripOffsetCursorKey(rows: unknown[]): void {
	for (const row of rows) {
		if (isRecord(row)) Reflect.deleteProperty(row, "id");
	}
}

/**
 * One keyset page of a catalog list: the rows after the cursor's row in the requested sort, plus the
 * cursor of the page after it. The sort value of the cursor row is read back by id, so the cursor
 * stays valid for any projection. Only a plain column can anchor a cursor.
 */
async function findKeysetPage<TTable extends DatabaseTables, TFilters extends object, TSorting extends SortQuery, F extends string, TRow>({
	access,
	queryMap,
	findMany,
	cursor,
	limit,
	fields,
	sorting,
	where,
	countKey,
}: {
	access: TableAccess<TTable>;
	queryMap: QueryMap<TFilters, TSorting>;
	findMany: FindManyPageFn<F, TRow>;
	cursor: string;
	limit: number;
	fields: FieldsConfig<F>;
	sorting: TSorting | undefined;
	where: SQL | undefined;
	countKey: unknown;
}): Promise<PaginatedResponse<TRow>> {
	const keysetSort = resolveKeysetSort(access, queryMap, sorting);
	if (!keysetSort) {
		throw new DomainError("validation", "Cursor pagination is not available for this sort", { code: "validation.cursor_unsupported_sort" });
	}
	const { column: sortExpression, order } = keysetSort;
	const anchorId = decodeListCursor(cursor);
	const [anchor] = await databaseFactory
		.getClient()
		.select({ value: sortExpression })
		.from(access.table)
		.where(eq(access.primaryKeyColumn, anchorId))
		.limit(1);
	if (!anchor) throw missingCursorRow();

	const after = listKeysetCondition({ column: sortExpression, key: access.primaryKeyColumn, order, anchorId, anchorValue: anchor.value });
	const orderBy = withTiebreaker(applySorting(sortExpression, order), access.primaryKeyColumn, order);
	const [total, loaded] = await Promise.all([
		cachedCount(access.tableName, countKey, () => access.count({ where })),
		findMany({
			where: where ? and(where, after) : after,
			orderBy,
			limit: limit + 1,
			pageLimit: limit,
			offset: 0,
			fields: withCursorKey(fields),
		}),
	]);
	// Page-limit-aware loaders already sliced the lookahead row before loading
	// relations and report `hasMore`; plain loaders return `limit + 1` rows.
	const data = Array.isArray(loaded) ? loaded.slice(0, limit) : loaded.rows.slice(0, limit);
	const hasMore = Array.isArray(loaded) ? loaded.length > limit : loaded.hasMore;
	const last = data.at(-1);
	const lastId = isRecord(last) && typeof last.id === "string" ? last.id : undefined;
	const nextCursor = hasMore && lastId !== undefined ? encodeListCursor(lastId) : undefined;

	return {
		page: 1,
		limit,
		total,
		totalPages: total > 0 ? Math.ceil(total / limit) : 0,
		data,
		hasMore: nextCursor !== undefined,
		...(nextCursor === undefined ? {} : { nextCursor }),
	};
}

/**
 * Builds the standard paginated-list delegate of a repository.
 *
 * The query map owns the filters and the sort; the loader returns the page
 * rows, so a repository that hydrates relations keeps its enriched row type.
 */
export function definePagedFind<TTable extends DatabaseTables, TFilters extends object, TSorting extends SortQuery, TRow>(options: {
	access: TableAccess<TTable>;
	queryMap: QueryMap<TFilters, TSorting>;
	findMany: <F extends string>(params: FindManyPageParams<F>) => Promise<Array<SelectFields<TRow, F>>>;
}) {
	return async <F extends string>(
		query?: PaginationQuery & FieldsQuery<F> & TFilters & TSorting,
	): Promise<PaginatedResponse<SelectFields<TRow, F>>> =>
		await findPageWithQueryMap<TTable, TFilters, TSorting, F, SelectFields<TRow, F>>({
			access: options.access,
			queryMap: options.queryMap,
			query,
			findMany: options.findMany,
		});
}

export async function findById<TTable extends DatabaseTables, F extends string>(
	repository: TableAccessBase<TTable>,
	{ primaryId, fields, tx }: { primaryId: string; fields?: FieldsConfig<F> | undefined; tx?: DatabaseTransaction | undefined },
): Promise<SelectFields<TableSelect<TTable>, F> | undefined> {
	// The by-id reader serves the default projection from a prepared statement
	// and only builds a dynamic projection when fields are asked for.
	return await selectByIdWithFields(repository, { primaryId, fields, tx });
}

/** Distinct, non-empty ids in first-seen order: an empty id never matches a row. */
function uniqueNonEmptyIds(ids: readonly string[]): string[] {
	return unique(ids.filter((id) => id.length > 0));
}

export async function findByIds<TTable extends DatabaseTables, F extends string>(
	repository: TableAccessBase<TTable>,
	{
		ids,
		fields,
		orderBy,
		tx,
	}: {
		ids: readonly string[];
		fields?: FieldsConfig<F> | undefined;
		orderBy?: SQL | undefined;
		tx?: DatabaseTransaction | undefined;
	},
): Promise<Array<SelectFields<TableSelect<TTable>, F>>> {
	const uniqueIds = uniqueNonEmptyIds(ids);
	if (uniqueIds.length === 0) return [];

	// SQLite binds one parameter per id — chunk oversized id lists so one call
	// cannot exceed the per-statement variable limit. Cross-chunk ORDER BY is
	// only preserved within each chunk; only oversized lists take this path.
	return await mapChunked(uniqueIds, (idChunk) =>
		findManyRows(repository, {
			where: inArray(repository.primaryKeyColumn, idChunk),
			orderBy,
			fields,
			tx,
		}),
	);
}

export async function findByColumnIn<TTable extends DatabaseTables, F extends string>(
	repository: TableAccessBase<TTable>,
	column: SQLiteColumn,
	values: ReadonlyArray<string | number>,
	params?: SelectManyParams & { fields?: FieldsConfig<F> | undefined },
): Promise<Array<SelectFields<TableSelect<TTable>, F>>> {
	const uniqueValues = unique(values.filter((value) => isNotNullish(value)));
	if (uniqueValues.length === 0) return [];

	// Same variable-limit chunking as findByIds — cross-chunk ORDER BY holds
	// only within a chunk; only oversized lists take the multi-query path.
	return await mapChunked(uniqueValues, (valueChunk) => {
		const where = params?.where ? and(inArray(column, valueChunk), params.where) : inArray(column, valueChunk);

		return findManyRows(repository, { ...params, where });
	});
}

/**
 * Which of `ids` exist in the table — one chunked read for bulk prechecks.
 * Duplicates are dropped first, so the result set never depends on input order.
 */
export async function findExistingIds<TTable extends DatabaseTables>(
	repository: TableAccessBase<TTable>,
	ids: readonly string[],
	{ column = repository.primaryKeyColumn, tx }: { column?: SQLiteColumn | undefined; tx?: DatabaseTransaction | undefined } = {},
): Promise<Set<string>> {
	const uniqueIds = uniqueNonEmptyIds(ids);
	if (uniqueIds.length === 0) return new Set();

	const rows = await mapChunked(uniqueIds, (idChunk) =>
		databaseFactory.getClient({ tx }).select({ id: column }).from(repository.table).where(inArray(column, idChunk)),
	);

	return new Set(rows.map((row) => String(row.id)));
}

export interface OffsetPageParams<TRow> {
	/** Only the identity fields are needed: the table name keys the count cache and the key column breaks ties. */
	access: { tableName: string; primaryKeyColumn: SQLiteColumn };
	where?: SQL | undefined;
	orderBy?: SQL | undefined;
	limit: number;
	offset: number;
	findMany: (page: { where?: SQL | undefined; orderBy: SQL; limit: number; offset: number }) => PromiseLike<TRow[]>;
	count: () => Promise<number>;
	/** Opts into the shared 10 s count cache; omit for an exact total. */
	countKey?: unknown;
	/** Direction of the appended primary-key tiebreaker; defaults to the usual newest-first lists. */
	tiebreakerOrder?: "asc" | "desc" | undefined;
}

/**
 * One offset page plus its total, with the primary key appended as a
 * tiebreaker. Callers pass their own loader and count so repositories that
 * project columns or map rows keep doing so, while the pagination contract
 * (parallel count, stable ordering) lives in one place. Without a sort the page
 * is ordered by the primary key alone, so consecutive pages never overlap.
 */
export async function findOffsetPage<TRow>({
	access,
	where,
	orderBy,
	limit,
	offset,
	findMany,
	count,
	countKey,
	tiebreakerOrder = "desc",
}: OffsetPageParams<TRow>): Promise<{ data: TRow[]; total: number }> {
	const ordered = orderBy
		? withTiebreaker(orderBy, access.primaryKeyColumn, tiebreakerOrder)
		: applySorting(access.primaryKeyColumn, tiebreakerOrder);
	const countPromise = countKey === undefined ? count() : cachedCount(access.tableName, countKey, count);
	const [total, data] = await Promise.all([countPromise, findMany({ where, orderBy: ordered, limit, offset })]);

	return { data, total };
}

/**
 * Aggregate counters for dashboard cards: one `COUNT(*)`, one `SUM` and named
 * `COUNT(CASE WHEN <filter> THEN 1 END)` metrics in a single scan.
 */
export async function countAggregates<TTable extends DatabaseTables>(
	repository: TableAccessBase<TTable>,
	{
		total = "total",
		sum,
		counts,
		tx,
	}: {
		total?: string | false | undefined;
		sum?: { key: string; column: SQLiteColumn } | undefined;
		counts?: Record<string, SQL | undefined> | undefined;
		tx?: DatabaseTransaction | undefined;
	},
): Promise<Record<string, number>> {
	const selection: Record<string, SQL<number>> = {};
	if (total !== false) selection[total] = sql<number>`count(*)`.mapWith(Number);
	if (sum) selection[sum.key] = sql<number>`coalesce(sum(${sum.column}), 0)`.mapWith(Number);

	for (const [key, filter] of Object.entries(counts ?? {})) {
		selection[key] = filter ? sql<number>`count(case when ${filter} then 1 end)`.mapWith(Number) : sql<number>`count(*)`.mapWith(Number);
	}

	const [row] = await databaseFactory.getClient({ tx }).select(selection).from(repository.table);

	return row ?? {};
}

export async function findManyRows<TTable extends DatabaseTables, F extends string>(
	repository: TableAccessBase<TTable>,
	{ fields, ...params }: SelectManyParams & { fields?: FieldsConfig<F> | undefined } = {},
): Promise<Array<SelectFields<TableSelect<TTable>, F>>> {
	return await selectManyWithFields(repository, { fields, ...params });
}

export async function countRows<TTable extends DatabaseTables>(
	repository: TableAccessBase<TTable>,
	{ primaryId, where, tx }: { primaryId?: string | undefined; where?: SQL | undefined; tx?: DatabaseTransaction | undefined } = {},
): Promise<number> {
	const whereClause = primaryId ? eq(repository.primaryKeyColumn, primaryId) : where;

	return await databaseFactory.getClient({ tx }).$count(repository.table, whereClause);
}

export async function isExists<TTable extends DatabaseTables>(
	repository: TableAccessBase<TTable>,
	{ primaryId, where, tx }: { primaryId?: string | undefined; where?: SQL | undefined; tx?: DatabaseTransaction | undefined },
): Promise<boolean> {
	if (!(where || primaryId))
		throw new DomainError("internal", `${repository.tableName}: isExists requires 'primaryId' or 'where'`, {
			code: "table_access.lookup_key_missing",
		});

	const whereClause = primaryId ? eq(repository.primaryKeyColumn, primaryId) : where;
	const [result] = await databaseFactory
		.getClient({ tx })
		.select({ exists: sql<number>`1`.mapWith(Number) })
		.from(repository.table)
		.where(whereClause)
		.limit(1);

	return result?.exists === 1;
}
