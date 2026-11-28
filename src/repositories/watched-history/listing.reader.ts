import type {
	CursorPaginatedResponse,
	CursorPaginationQuery,
	FieldsQuery,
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
import { cachedCount, filterSignature } from "@/integrations/drizzle-orm/query/table-access/row-count.cache";
import { metadataImageOn, metadataOn } from "@/integrations/drizzle-orm/utils/join-conditions.utils";
import { titleMatchFilter } from "@/repositories/metadata-filters.utils";
import { unique } from "@/utils/array.utils";
import { DomainError } from "@/utils/domain.errors";
import { coerceBoolean } from "@/utils/type.utils";
import { watchedHistory } from "./shared.schema";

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

function watchedAtFilter(value: string, bound: "from" | "to"): SQL {
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) {
		throw new DomainError("validation", "Invalid watched-at date", { code: "validation.invalid_date", params: { field: "watchedAt" } });
	}

	return bound === "from" ? gte(schema.watchedHistory.watchedAt, date) : lte(schema.watchedHistory.watchedAt, date);
}

/** The public filter contract: one SQL handler per declared key, shared by the page and its COUNT. */
export const watchedHistoryQueryMap: QueryMap<WatchedHistoryFilters, WatchedHistorySorting> = {
	filters: {
		q: (value: string) => {
			const term = value.trim();
			return filesMatching(term ? titleMatchFilter(term, "contains-or-id") : sql`1 = 0`);
		},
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
	filters?: WatchedHistoryFilters | undefined;
}

/** Cursor mode orders by the full key (watchedAt, id); the offset path adds the
 * id tiebreaker so pages stay deterministic for equal timestamps. */
function orderByFor(cursor: CreatedAtCursor | undefined, sortColumn: SQLWrapper, sortOrder: "asc" | "desc"): SQL[] {
	if (cursor) return [sql`${desc(schema.watchedHistory.watchedAt)}, ${desc(schema.watchedHistory.id)}`];

	return [sortOrder === "asc" ? asc(sortColumn) : desc(sortColumn), sql`${schema.watchedHistory.id}`];
}

export async function countForProfile(profileId: string, filters?: WatchedHistoryFilters): Promise<number> {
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
	query: CursorPaginationQuery & FieldsQuery & WatchedHistoryFilters & WatchedHistorySorting,
): Promise<CursorPaginatedResponse<WatchedHistoryWithRelations>> {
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
