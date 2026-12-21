import type {
	CursorPaginationQuery,
	FieldsQuery,
	Page,
	WatchedHistoryFilters,
	WatchedHistoryListItem,
	WatchedHistorySorting,
	WatchedHistoryWithRelations,
} from "@reelvault/sdk/common";
import { and, asc, desc, eq, gte, inArray, lte, type SQL, sql, type SQLWrapper } from "drizzle-orm";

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
import { metadataImageOn } from "@/integrations/drizzle-orm/utils/join-conditions.utils";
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

/** One history row of a page plus the file's title/episode keys the relation loads key on. */
interface WatchedHistoryCoreRow {
	history: typeof schema.watchedHistory.$inferSelect;
	metadataId: string;
	episodeId: string | null;
	/** The title row, present only when the metadata relation was requested and the page joined it. */
	metadata?: typeof schema.metadata.$inferSelect | undefined;
}

/** A page row with the relations its include set asked for; an unasked relation key is absent. */
export interface WatchedMediaRow {
	history: typeof schema.watchedHistory.$inferSelect;
	metadata?: typeof schema.metadata.$inferSelect;
	episode?: typeof schema.episodes.$inferSelect | null;
	season?: typeof schema.seasons.$inferSelect | null;
	backdrop?: typeof schema.images.$inferSelect | null;
}

/**
 * The lean page: history rows joined to their file, plus their title when the
 * metadata relation is requested. The file's NOT NULL metadata FK (enforced
 * with foreign keys on) guarantees the title exists, so the remaining
 * title/episode/season rows load by key in `attachWatchedRelations` — and only
 * for the relations the caller asked for.
 */
async function findWatchedRows(
	profileId: string,
	options: WatchedHistoryPageOptions,
	includeMetadata: boolean,
): Promise<WatchedHistoryCoreRow[]> {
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
	const orderBy = orderByFor(cursor, sortColumn, sortOrder);
	const pageOffset = cursor ? 0 : offset;

	if (includeMetadata) {
		return await client
			.select({
				history: schema.watchedHistory,
				metadataId: schema.mediaFiles.metadataId,
				episodeId: schema.mediaFiles.episodeId,
				metadata: schema.metadata,
			})
			.from(schema.watchedHistory)
			.innerJoin(schema.mediaFiles, eq(schema.mediaFiles.id, schema.watchedHistory.mediaFileId))
			.innerJoin(schema.metadata, eq(schema.metadata.id, schema.mediaFiles.metadataId))
			.where(where)
			.orderBy(...orderBy)
			.limit(limit)
			.offset(pageOffset);
	}

	return await client
		.select({
			history: schema.watchedHistory,
			metadataId: schema.mediaFiles.metadataId,
			episodeId: schema.mediaFiles.episodeId,
		})
		.from(schema.watchedHistory)
		.innerJoin(schema.mediaFiles, eq(schema.mediaFiles.id, schema.watchedHistory.mediaFileId))
		.where(where)
		// Honor the route's declared sortBy/sortOrder contract (audit 2026-09-15).
		// The id tiebreaker keeps offset pages deterministic for equal timestamps.
		.orderBy(...orderBy)
		.limit(limit)
		.offset(pageOffset);
}

async function loadEpisodesById(episodeIds: string[]): Promise<Map<string, typeof schema.episodes.$inferSelect>> {
	if (episodeIds.length === 0) return new Map();

	const rows = await databaseFactory.getClient().select().from(schema.episodes).where(inArray(schema.episodes.id, episodeIds));

	return new Map(rows.map((row) => [row.id, row]));
}

async function loadSeasonsById(seasonIds: string[]): Promise<Map<string, typeof schema.seasons.$inferSelect>> {
	if (seasonIds.length === 0) return new Map();

	const rows = await databaseFactory.getClient().select().from(schema.seasons).where(inArray(schema.seasons.id, seasonIds));

	return new Map(rows.map((row) => [row.id, row]));
}

/** Backdrops batched for the page instead of one correlated subquery per row; the first image per title wins. */
async function loadBackdropByMetadataId(metadataIds: string[]): Promise<Map<string, typeof schema.images.$inferSelect>> {
	const backdropByMetadataId = new Map<string, typeof schema.images.$inferSelect>();
	if (metadataIds.length === 0) return backdropByMetadataId;

	const backdrops = await databaseFactory
		.getClient()
		.select({ metadataId: schema.metadataImages.metadataId, image: schema.images })
		.from(schema.metadataImages)
		.innerJoin(schema.images, metadataImageOn)
		.where(and(inArray(schema.metadataImages.metadataId, metadataIds), eq(schema.metadataImages.imageType, "backdrop")));
	for (const backdrop of backdrops) {
		if (!backdropByMetadataId.has(backdrop.metadataId)) backdropByMetadataId.set(backdrop.metadataId, backdrop.image);
	}

	return backdropByMetadataId;
}

/** The relations a page loads: every one without an include set, else exactly the named ones. */
function wantedWatchedRelations(include?: ReadonlySet<string>) {
	return {
		metadata: include === undefined || include.has("metadata"),
		episode: include === undefined || include.has("episode"),
		season: include === undefined || include.has("season"),
		backdrop: include === undefined || include.has("backdrop"),
	};
}

/**
 * Loads only the relations in `include` (every relation when `include` is
 * omitted) for rows already sliced to the page, and attaches them by key. The
 * title rides the page statement when it was requested, so it is only mapped
 * here, never queried again.
 */
async function attachWatchedRelations(rows: WatchedHistoryCoreRow[], include?: ReadonlySet<string>): Promise<WatchedMediaRow[]> {
	const { metadata: wantMetadata, episode: wantEpisode, season: wantSeason, backdrop: wantBackdrop } = wantedWatchedRelations(include);
	const metadataById = new Map<string, typeof schema.metadata.$inferSelect>();
	for (const row of rows) {
		if (row.metadata) metadataById.set(row.metadataId, row.metadata);
	}
	const episodeIds = unique(rows.flatMap((row) => (row.episodeId ? [row.episodeId] : [])));

	const [episodeById, backdropByMetadataId] = await Promise.all([
		loadEpisodesById(wantEpisode || wantSeason ? episodeIds : []),
		loadBackdropByMetadataId(wantBackdrop ? unique(rows, (row) => row.metadataId) : []),
	]);
	const seasonById = await loadSeasonsById(wantSeason ? unique([...episodeById.values()], (episode) => episode.seasonId) : []);
	const relations: LoadedWatchedRelations = {
		wantMetadata,
		wantEpisode,
		wantSeason,
		wantBackdrop,
		metadataById,
		episodeById,
		seasonById,
		backdropByMetadataId,
	};

	return rows.map((row) => toWatchedMediaRow(row, relations));
}

/** The loaded relation rows `toWatchedMediaRow` attaches, with the include flags that asked for each. */
interface LoadedWatchedRelations {
	wantMetadata: boolean;
	wantEpisode: boolean;
	wantSeason: boolean;
	wantBackdrop: boolean;
	metadataById: Map<string, typeof schema.metadata.$inferSelect>;
	episodeById: Map<string, typeof schema.episodes.$inferSelect>;
	seasonById: Map<string, typeof schema.seasons.$inferSelect>;
	backdropByMetadataId: Map<string, typeof schema.images.$inferSelect>;
}

function toWatchedMediaRow(row: WatchedHistoryCoreRow, relations: LoadedWatchedRelations): WatchedMediaRow {
	const media: WatchedMediaRow = { history: row.history };
	if (relations.wantMetadata) {
		const metadata = relations.metadataById.get(row.metadataId);
		if (metadata) media.metadata = metadata;
	}
	if (relations.wantEpisode) media.episode = row.episodeId ? (relations.episodeById.get(row.episodeId) ?? null) : null;
	if (relations.wantSeason) {
		const episode = row.episodeId ? relations.episodeById.get(row.episodeId) : undefined;
		media.season = episode ? (relations.seasonById.get(episode.seasonId) ?? null) : null;
	}
	if (relations.wantBackdrop) media.backdrop = relations.backdropByMetadataId.get(row.metadataId) ?? null;

	return media;
}

/** A profile's plays with the asked-for title, episode, season and backdrop relations (all of them by default). */
export async function findWatchedWithMedia(
	profileId: string,
	options: WatchedHistoryPageOptions,
	include?: ReadonlySet<string>,
): Promise<WatchedMediaRow[]> {
	const rows = await findWatchedRows(profileId, options, wantedWatchedRelations(include).metadata);

	return attachWatchedRelations(rows, include);
}

/** Without an include set the page carries every relation, as direct callers have always seen it. */
export async function findWatchedPage(
	profileId: string,
	query: CursorPaginationQuery & FieldsQuery & WatchedHistoryRepositoryFilters & WatchedHistorySorting,
): Promise<Page<WatchedHistoryWithRelations>>;
/** With an include set the page carries only the named relations; an empty set is the history core alone. */
export async function findWatchedPage(
	profileId: string,
	query: CursorPaginationQuery & FieldsQuery & WatchedHistoryRepositoryFilters & WatchedHistorySorting,
	include: ReadonlySet<string>,
): Promise<Page<WatchedHistoryListItem>>;
export async function findWatchedPage(
	profileId: string,
	query: CursorPaginationQuery & FieldsQuery & WatchedHistoryRepositoryFilters & WatchedHistorySorting,
	include?: ReadonlySet<string>,
): Promise<Page<WatchedHistoryListItem>> {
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
	const [total, lookaheadRows] = await Promise.all([
		cachedCount("watchedHistory", countKey, () => countForProfile(profileId, query)),
		findWatchedRows(
			profileId,
			{
				// One extra row tells us whether a cursor is actually needed; a full
				// final page no longer promises a next page that has no rows.
				limit: cursorMode ? pagination.limit + 1 : pagination.limit,
				offset: pagination.offset,
				sortBy,
				sortOrder,
				cursor,
				filters: query,
			},
			wantedWatchedRelations(include).metadata,
		),
	]);

	const hasMoreRows = cursorMode && lookaheadRows.length > pagination.limit;
	const pageRows = hasMoreRows ? lookaheadRows.slice(0, pagination.limit) : lookaheadRows;
	const mediaRows = await attachWatchedRelations(pageRows, include);
	const data: WatchedHistoryListItem[] = mediaRows.map((row) => {
		const item: WatchedHistoryListItem = {
			...row.history,
			createdAt: row.history.createdAt.toISOString(),
			updatedAt: row.history.updatedAt.toISOString(),
			watchedAt: row.history.watchedAt.toISOString(),
		};
		if (row.metadata !== undefined) {
			item.metadata = {
				...row.metadata,
				createdAt: row.metadata.createdAt.toISOString(),
				updatedAt: row.metadata.updatedAt.toISOString(),
			};
		}
		if (row.episode !== undefined) {
			if (row.episode) {
				item.episode = {
					...row.episode,
					createdAt: row.episode.createdAt.toISOString(),
					updatedAt: row.episode.updatedAt.toISOString(),
				};
			} else {
				item.episode = null;
			}
		}
		if (row.season !== undefined) {
			if (row.season) {
				item.season = {
					...row.season,
					createdAt: row.season.createdAt.toISOString(),
					updatedAt: row.season.updatedAt.toISOString(),
				};
			} else {
				item.season = null;
			}
		}
		if (row.backdrop !== undefined) {
			if (row.backdrop) {
				item.backdrop = {
					...row.backdrop,
					createdAt: row.backdrop.createdAt.toISOString(),
					updatedAt: row.backdrop.updatedAt.toISOString(),
				};
			} else {
				item.backdrop = null;
			}
		}

		return item;
	});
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
