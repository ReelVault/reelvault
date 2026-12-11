import type {
	CursorPaginationQuery,
	FieldsQuery,
	PaginatedResponse,
	WatchedHistoryFilters,
	WatchedHistorySorting,
	WatchedHistoryWithRelations,
} from "@reelvault/sdk/common";
import { and, asc, desc, eq, gte, inArray, lte, type SQL, type SQLWrapper, sql } from "drizzle-orm";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import {
	type CreatedAtCursor,
	decodeCursorFor,
	encodeCursor,
	keysetWhere,
} from "@/integrations/drizzle-orm/query/keyset/keyset-cursor.utils";
import { createPageResponse, parsePagination } from "@/integrations/drizzle-orm/query/pagination.utils";
import { combineFilters } from "@/integrations/drizzle-orm/query/parsing/filtering.parser";
import { buildWhereConditions, type QueryMap } from "@/integrations/drizzle-orm/query/parsing/query.parser";
import { withTiebreaker } from "@/integrations/drizzle-orm/query/parsing/sorting.parser";
import { cachedCount, filterSignature } from "@/integrations/drizzle-orm/query/table-access/row-count.cache";
import { metadataImageOn, metadataOn } from "@/integrations/drizzle-orm/utils/join-conditions.utils";
import {
	buildContentRatingPolicyFilter,
	buildQFilter,
	type ContentRatingPolicyFilter,
} from "@/repositories/catalog/metadata-filters.utils";
import { unique } from "@/utils/array/array.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { parseDateRangeBound } from "@/utils/time/time.utils";
import { coerceBoolean } from "@/utils/types/type.utils";
import { watchedHistory } from "./watched-history-access.utils";

/** Every media file of a title, used to keep catalog filters independent of the joined page row. */
function filesMatching(condition: SQL): SQL {
	return inArray(
		schema.watchedHistory.mediaFileId,
		databaseFactory
			.getClient()
			.select({ id: schema.mediaFiles.id })
			.from(schema.mediaFiles)
			.innerJoin(schema.metadata, eq(schema.metadata.id, schema.mediaFiles.metadataId))
			.where(condition),
	);
}

/** A date-only bound spans its whole UTC day; a full timestamp stays exact. */
function watchedAtFilter(value: string, bound: "from" | "to"): SQL {
	const date = parseDateRangeBound(value, bound);
	if (Number.isNaN(date.getTime())) {
		throw new DomainError("validation", "Invalid watched-at date", { code: "validation.invalid_date", params: { field: "watchedAt" } });
	}

	return bound === "from" ? gte(schema.watchedHistory.watchedAt, date) : lte(schema.watchedHistory.watchedAt, date);
}

/** The public filters plus the server-derived rating ceiling; the ceiling is not a query-string key. */
export type WatchedHistoryRepositoryFilters = WatchedHistoryFilters & {
	contentRatingPolicy?: ContentRatingPolicyFilter | undefined;
};

/** The public filter contract: one SQL handler per declared key, shared by the page and its COUNT. */
export const watchedHistoryQueryMap: QueryMap<WatchedHistoryRepositoryFilters, WatchedHistorySorting> = {
	filters: {
		// FTS5 candidates keep the scan bounded to the profile's rows; an empty
		// term deliberately matches no rows instead of falling back to the list.
		q: (value: string) => filesMatching(buildQFilter(value) ?? sql`1 = 0`),
		metadataId: (value: string) => filesMatching(eq(schema.mediaFiles.metadataId, value)),
		libraryId: (value: string) =>
			inArray(
				schema.watchedHistory.mediaFileId,
				databaseFactory
					.getClient()
					.select({ id: schema.mediaFiles.id })
					.from(schema.mediaFiles)
					.where(eq(schema.mediaFiles.libraryId, value)),
			),
		type: (value: "movie" | "tv_show") => filesMatching(eq(schema.metadata.type, value)),
		completed: (value: boolean | string) => eq(schema.watchedHistory.isFullWatch, coerceBoolean(value)),
		watchedAtFrom: (value: string) => watchedAtFilter(value, "from"),
		watchedAtTo: (value: string) => watchedAtFilter(value, "to"),
		contentRatingPolicy: (value: ContentRatingPolicyFilter) => filesMatching(buildContentRatingPolicyFilter(value)),
	},
	orderBy: {
		watchedAt: schema.watchedHistory.watchedAt,
		createdAt: schema.watchedHistory.createdAt,
	},
};

export interface WatchedHistoryPageOptions {
	limit?: number | undefined;
	offset?: number | undefined;
	sortBy?: "watchedAt" | "createdAt" | undefined;
	sortOrder?: "asc" | "desc" | undefined;
	/** Keyset position — takes precedence over offset and forces watchedAt-desc ordering. */
	cursor?: CreatedAtCursor | undefined;
	filters?: WatchedHistoryRepositoryFilters | undefined;
}

/** Cursor mode orders by the full key (watchedAt, id); the offset path adds the
 * id tiebreaker so pages stay deterministic for equal timestamps. Both terms
 * follow the sort direction — a DESC sort with an ASC id is a mixed-direction
 * ORDER BY that SQLite can only serve with a temp B-tree. */
function orderByFor(cursor: CreatedAtCursor | undefined, sortColumn: SQLWrapper, sortOrder: "asc" | "desc"): SQL[] {
	if (cursor) return [withTiebreaker(desc(schema.watchedHistory.watchedAt), schema.watchedHistory.id, "desc")];

	return [withTiebreaker(sortOrder === "asc" ? asc(sortColumn) : desc(sortColumn), schema.watchedHistory.id, sortOrder)];
}

export async function countForProfile(profileId: string, filters?: WatchedHistoryRepositoryFilters): Promise<number> {
	const where = combineFilters([
		eq(schema.watchedHistory.profileId, profileId),
		buildWhereConditions(filters, watchedHistoryQueryMap.filters),
	]);

	return await watchedHistory.count({ where });
}

/** A profile's plays with the title, episode and season they belong to, plus each title's backdrop. */
export async function findWatchedWithMedia(profileId: string, options: WatchedHistoryPageOptions) {
	const { limit = 50, offset = 0, sortBy = "watchedAt", sortOrder = "desc", cursor, filters } = options;
	const client = databaseFactory.getClient();
	const sortColumn = sortBy === "createdAt" ? schema.watchedHistory.createdAt : schema.watchedHistory.watchedAt;

	// Cursor mode orders by the full key (watchedAt, id) so pagination stays
	// deterministic even when rows share a timestamp. Filters are part of both
	// the page and its COUNT, and the profile predicate is never caller-supplied.
	const where = combineFilters([
		eq(schema.watchedHistory.profileId, profileId),
		buildWhereConditions(filters, watchedHistoryQueryMap.filters),
		cursor ? keysetWhere(schema.watchedHistory.watchedAt, schema.watchedHistory.id, cursor) : undefined,
	]);

	const rows = await client
		.select({
			history: schema.watchedHistory,
			metadata: schema.metadata,
			episode: schema.episodes,
			season: schema.seasons,
		})
		.from(schema.watchedHistory)
		.innerJoin(schema.mediaFiles, eq(schema.mediaFiles.id, schema.watchedHistory.mediaFileId))
		.innerJoin(schema.metadata, metadataOn(schema.mediaFiles.metadataId))
		.leftJoin(schema.episodes, eq(schema.episodes.id, schema.mediaFiles.episodeId))
		.leftJoin(schema.seasons, eq(schema.seasons.id, schema.episodes.seasonId))
		.where(where)
		// Honor the route's declared sortBy/sortOrder contract (audit 2026-09-15).
		// The id tiebreaker keeps offset pages deterministic for equal timestamps.
		.orderBy(...orderByFor(cursor, sortColumn, sortOrder))
		.limit(limit)
		.offset(cursor ? 0 : offset);

	// Backdrops batched for the page instead of one correlated subquery per row.
	const metadataIds = unique(rows, (row) => row.metadata.id);
	const backdropByMetadataId = new Map<string, typeof schema.images.$inferSelect | undefined>();
	if (metadataIds.length > 0) {
		const backdrops = await client
			.select({ metadataId: schema.metadataImages.metadataId, image: schema.images })
			.from(schema.metadataImages)
			.innerJoin(schema.images, metadataImageOn)
			.where(and(inArray(schema.metadataImages.metadataId, metadataIds), eq(schema.metadataImages.imageType, "backdrop")));
		for (const backdrop of backdrops) {
			if (!backdropByMetadataId.has(backdrop.metadataId)) backdropByMetadataId.set(backdrop.metadataId, backdrop.image);
		}
	}

	return rows.map((row) => ({ ...row, backdrop: backdropByMetadataId.get(row.metadata.id) ?? null }));
}

export async function findWatchedPage(
	profileId: string,
	query: CursorPaginationQuery & FieldsQuery & WatchedHistoryRepositoryFilters & WatchedHistorySorting,
): Promise<PaginatedResponse<WatchedHistoryWithRelations>> {
	const pagination = parsePagination(query);
	const sortBy = query.sortBy ?? "watchedAt";
	const sortOrder = query.sortOrder ?? "desc";
	// Keyset pagination on the default listing (watchedAt desc) — offset pages
	// scan past all preceding joined rows, a cursor seeks straight to the key.
	const cursorMode = sortBy === "watchedAt" && sortOrder === "desc";
	const cursor = decodeCursorFor(query.cursor, cursorMode, "Pagination cursor requires descending watchedAt sorting");

	// The total is cached for the count cache's 10 s TTL and is not invalidated on
	// history writes, so a page may report a total up to 10 s stale. The key carries
	// the profile and every active filter, so different filter sets never share it.
	const countKey = [["profileId", profileId], ...filterSignature(query, watchedHistoryQueryMap.filters)];
	const [total, rows] = await Promise.all([
		cachedCount("watchedHistory", countKey, () => countForProfile(profileId, query)),
		findWatchedWithMedia(profileId, {
			// One extra row tells us whether a cursor is actually needed; a full
			// final page no longer promises a next page that has no rows.
			limit: cursorMode ? pagination.limit + 1 : pagination.limit,
			offset: pagination.offset,
			sortBy,
			sortOrder,
			cursor,
			filters: query,
		}),
	]);

	const hasMoreRows = cursorMode && rows.length > pagination.limit;
	const pageRows = hasMoreRows ? rows.slice(0, pagination.limit) : rows;
	const data: WatchedHistoryWithRelations[] = pageRows.map(({ history, metadata, episode, season, backdrop }) => ({
		...history,
		metadata,
		episode,
		season,
		backdrop,
	}));
	const response = createPageResponse({
		total,
		pagination: cursor ? { ...pagination, page: 1, offset: 0 } : pagination,
		data,
	});

	// The default listing is cursor mode, so the FIRST page must already carry
	// nextCursor — gating on the incoming cursor would starve it forever.
	if (!hasMoreRows) return response;

	const last = pageRows.at(-1);
	if (!last) return response;

	return { ...response, nextCursor: encodeCursor({ createdAt: last.history.watchedAt.getTime(), id: last.history.id }) };
}
