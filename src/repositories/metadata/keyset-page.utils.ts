import type {
	CursorPaginationQuery,
	MetadataSorting,
	MetadataWithRelation,
	PaginatedResponse,
	PaginationConfig,
	SelectFields,
} from "@reelvault/sdk/common";
import { and, type SQL, type SQLWrapper } from "drizzle-orm";
import { schema } from "@/integrations/drizzle-orm/database.schema";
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
import { resolveSortOrder } from "@/integrations/drizzle-orm/query/parsing/query.parser";
import { titleSortKey } from "@/integrations/drizzle-orm/utils/title-sort-key.utils";
import type { CatalogGroup } from "@/repositories/metadata/grouping.reader";
import { metadataQueryMap } from "@/repositories/metadata-filters.utils";
import type { metadataColumns } from "./shared.utils";

/** A page of metadata rows, keyset or offset, with the optional grouping the catalog list adds. */
export type MetadataPage<T> = PaginatedResponse<T> & { groups?: CatalogGroup[] };

/** Offset paging, or a keyset seek with the ordering it can encode. */
export type PageMode =
	| { kind: "offset"; where: SQL | undefined }
	| { kind: "keyset"; mode: KeysetMode; cursor: KeysetCursor | undefined; where: SQL | undefined };

/** True when the effective ordering is the descending createdAt keyset the cursor serves. */
function usesCreatedAtCursorOrdering(
	query: (CursorPaginationQuery & MetadataSorting) | undefined,
	sorting: MetadataSorting | undefined,
): boolean {
	const createdAtOrder = sorting?.sortBy === "createdAt" || (!sorting?.sortBy && query?.cursor !== undefined);

	return createdAtOrder && (sorting?.sortOrder === "desc" || !sorting?.sortOrder);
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
	if (mode.sort === "sortTitle" || mode.sort === "title") {
		// The sortTitle index is on a COALESCE expression; SQLite needs the
		// boundary term to seek it, the row value keeps the id tiebreaker exact.
		return keysetExpressionRowValueWhere(sortColumn, schema.metadata.id, cursor, mode.order);
	}

	return keysetRowValueWhere(sortColumn, schema.metadata.id, cursor, mode.order);
}

export function cursorFromRowFor(mode: KeysetMode): (row: typeof schema.metadata.$inferSelect) => KeysetCursor {
	if (mode.sort === "createdAt") return (row) => ({ createdAt: row.createdAt.getTime(), id: row.id });

	return (row) => ({ sortValue: titleSortKey(mode.sort === "sortTitle" ? (row.sortTitle ?? row.title) : row.title), id: row.id });
}

/** Columns needed to build the next cursor, on top of the badge columns every page needs. */
export function cursorRequiredFields(mode: KeysetMode | undefined): Array<keyof typeof metadataColumns> {
	if (mode?.sort === "sortTitle") return ["sortTitle", "title"];
	if (mode?.sort === "title") return ["title"];

	return [];
}

export function keysetPageResponse<F extends string>({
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

/**
 * How this request pages: keyset when the ordering can seek and the request is
 * on the first page or carries a cursor, offset otherwise. Also folds the cursor
 * into the data where, so the caller never combines the two itself.
 */
export function resolvePageMode(
	query: (CursorPaginationQuery & MetadataSorting) | undefined,
	sorting: MetadataSorting | undefined,
	hasCustomOrder: boolean,
	where: SQL | undefined,
	pagination: PaginationConfig,
): PageMode {
	const mode = resolveKeysetMode(query, sorting, hasCustomOrder);
	const keyset = mode !== undefined && (query?.cursor !== undefined || pagination.page <= 1);
	const cursor = decodeCursorForMode(
		query?.cursor,
		keyset,
		mode ?? { sort: "createdAt", order: "desc" },
		"Pagination cursor requires a keyset sorting",
	);
	if (mode === undefined || !keyset) return { kind: "offset", where };

	const cursorWhere = cursor === undefined ? undefined : keysetWhereFor(mode, cursor);

	return { kind: "keyset", mode, cursor, where: and(where, cursorWhere) };
}
