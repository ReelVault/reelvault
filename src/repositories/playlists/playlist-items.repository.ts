import type { Database } from "bun:sqlite";

import type { PlaylistCounts } from "@reelvault/sdk/common";
import { and, asc, count, desc, eq, exists, inArray, notExists, type SQL, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";

import type { PreMigrationRepair } from "@/integrations/drizzle-orm/database-migrations.runner";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { filterGte, filterLte } from "@/integrations/drizzle-orm/query/parsing/filtering.parser";
import { forEachChunked, mapChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";
import { episodes } from "@/integrations/drizzle-orm/schemas/catalog/episodes.schema";
import { metadata, metadataGenres } from "@/integrations/drizzle-orm/schemas/catalog/metadata.schema";
import { movies } from "@/integrations/drizzle-orm/schemas/catalog/movies.schema";
import { seasons } from "@/integrations/drizzle-orm/schemas/catalog/seasons.schema";
import { mediaFiles } from "@/integrations/drizzle-orm/schemas/media/media-files.schema";
import { playbackProgress } from "@/integrations/drizzle-orm/schemas/playback/playback-progress.schema";
import { playlistItems } from "@/integrations/drizzle-orm/schemas/playlists/playlist-items.schema";
import { playlists } from "@/integrations/drizzle-orm/schemas/playlists/playlists.schema";
import { profiles } from "@/integrations/drizzle-orm/schemas/users/profiles.schema";
import {
	buildContentRatingPolicyFilterFor,
	buildQFilter,
	type ContentRatingPolicyFilter,
} from "@/repositories/catalog/metadata-filters.utils";
import { chunk } from "@/utils/array/array.utils";
import { DomainError } from "@/utils/errors/domain.errors";

export type PlaylistItemRow = typeof playlistItems.$inferSelect;
export type PlaylistItemInsert = typeof playlistItems.$inferInsert;

/** The position an item should hold once a reorder is saved. */
export interface PlaylistItemPosition {
	id: string;
	position: number;
}

/** One visible item of a page, with whether an enabled file plays its title. */
export interface PlaylistItemPageEntry {
	item: PlaylistItemRow;
	playable: boolean;
}

/** One page of visible items with the counts the list response carries. */
export interface PlaylistItemPage {
	items: PlaylistItemPageEntry[];
	/** Visible items across every page. */
	total: number;
	/** Items the profile's rating ceiling keeps out of the list. */
	hiddenCount: number;
	/** Visible filtered items per type, the `type` filter itself excluded. */
	counts: { movie: number; tv_show: number };
}

/** The catalog filters of one items page; `watched` is scoped to the viewer profile by the service. */
export interface PlaylistItemFilters {
	q?: string | undefined;
	type?: "movie" | "tv_show" | undefined;
	libraryIds?: readonly string[] | undefined;
	genreIds?: readonly string[] | undefined;
	yearFrom?: number | undefined;
	yearTo?: number | undefined;
	watched?: { profileId: string; watched: boolean } | undefined;
}

const movieMetadata = alias(metadata, "playlist_item_movie_metadata");
const showMetadata = alias(metadata, "playlist_item_show_metadata");
const itemMetadata = alias(metadata, "playlist_item_own_metadata");

/** Correlated catalog probe over the item's own metadata row, so filters stay usable by COUNT without a join. */
function itemMetadataMatches(client: DatabaseTransaction, condition: SQL): SQL {
	return exists(
		client
			.select({ one: sql`1` })
			.from(metadata)
			.where(and(eq(metadata.id, playlistItems.metadataId), condition)),
	);
}

/** Whether a completed progress row of the profile plays one of the item's files (directly or as an episode). */
function watchedMatches(client: DatabaseTransaction, watched: { profileId: string; watched: boolean }): SQL {
	const filesOfItem = sql`(${mediaFiles.metadataId} = ${playlistItems.metadataId} or ${mediaFiles.episodeId} = ${playlistItems.metadataId})`;
	const probe = client
		.select({ one: sql`1` })
		.from(mediaFiles)
		.innerJoin(playbackProgress, eq(playbackProgress.mediaFileId, mediaFiles.id))
		.where(and(filesOfItem, eq(playbackProgress.profileId, watched.profileId), eq(playbackProgress.completed, true)));

	return watched.watched ? exists(probe) : notExists(probe);
}

/** The catalog-filter conditions of one items page over the joined item rows. */
function catalogFilterConditions(client: DatabaseTransaction, filters: PlaylistItemFilters | undefined, ignoreType: boolean): SQL[] {
	if (!filters) return [];
	const conditions: SQL[] = [];

	if (filters.q !== undefined) conditions.push(itemMetadataMatches(client, buildQFilter(filters.q) ?? sql`1 = 0`));
	if (!ignoreType && filters.type !== undefined) conditions.push(itemMetadataMatches(client, eq(metadata.type, filters.type)));
	if (filters.libraryIds !== undefined && filters.libraryIds.length > 0) {
		const filesOfItem = sql`(${mediaFiles.metadataId} = ${playlistItems.metadataId} or ${mediaFiles.episodeId} = ${playlistItems.metadataId})`;
		conditions.push(
			exists(
				client
					.select({ one: sql`1` })
					.from(mediaFiles)
					.where(and(filesOfItem, inArray(mediaFiles.libraryId, [...filters.libraryIds]))),
			),
		);
	}
	if (filters.genreIds !== undefined && filters.genreIds.length > 0) {
		conditions.push(
			exists(
				client
					.select({ one: sql`1` })
					.from(metadataGenres)
					.where(and(eq(metadataGenres.metadataId, playlistItems.metadataId), inArray(metadataGenres.genreId, [...filters.genreIds]))),
			),
		);
	}
	if (filters.yearFrom !== undefined)
		conditions.push(itemMetadataMatches(client, filterGte(metadata.releaseDate, `${filters.yearFrom}-01-01`)));
	if (filters.yearTo !== undefined)
		conditions.push(itemMetadataMatches(client, filterLte(metadata.releaseDate, `${filters.yearTo}-12-31`)));
	if (filters.watched !== undefined) conditions.push(watchedMatches(client, filters.watched));

	return conditions;
}

/** The type an item counts under: its show's for an episode, its own metadata row's otherwise. */
function itemType(): SQL {
	return sql`case when ${episodes.id} is not null and ${seasons.id} is not null and ${showMetadata.id} is not null then ${showMetadata.type} when ${movieMetadata.id} is not null then 'movie' else ${itemMetadata.type} end`;
}

/**
 * The hidden predicate for one playlist item over the joined title rows, mirroring `classifyPlaylistItem`: a
 * title the catalog lacks (no movie row, and no episode with a season and show behind it) falls to `else 0` and
 * is never hidden. When a valid episode title exists its show's rating decides, as the titles reader overwrites
 * a movie row sharing the id. `(allowed) is not 1` reads a NULL or false allowed-filter as disallowed, which is
 * how an unrated title is hidden when the policy excludes unrated titles.
 */
function hiddenPlaylistItem(contentRatingPolicy: ContentRatingPolicyFilter): SQL {
	const movieAllowed = buildContentRatingPolicyFilterFor(movieMetadata.contentRating, contentRatingPolicy);
	const showAllowed = buildContentRatingPolicyFilterFor(showMetadata.contentRating, contentRatingPolicy);

	return sql`case when ${episodes.id} is not null and ${seasons.id} is not null and ${showMetadata.id} is not null then ((${showAllowed}) is not 1) when ${movieMetadata.id} is not null then ((${movieAllowed}) is not 1) else 0 end`;
}

/**
 * Item, hidden and per-type visible totals of one playlist in one aggregate over the joined title rows.
 * The per-type counts use the same {@link itemType} CASE as the filtered counts, so the caller can reuse
 * them whenever no catalog filter narrows the counted rows; with `withTypeCounts` false the caller reads
 * only the hidden count, so the type CASEs are not selected and the returned counts are zero.
 */
async function countVisibleAndHidden(
	client: DatabaseTransaction,
	playlistId: string,
	hidden: SQL,
	withTypeCounts: boolean,
): Promise<{ totalItems: number; hiddenCount: number; counts: PlaylistCounts }> {
	const typeCase = itemType();
	const movieSum = sql<number>`coalesce(sum(case when not (${hidden}) and (${typeCase}) = 'movie' then 1 else 0 end), 0)`.mapWith(Number);
	const tvShowSum = sql<number>`coalesce(sum(case when not (${hidden}) and (${typeCase}) = 'tv_show' then 1 else 0 end), 0)`.mapWith(
		Number,
	);
	const zero = sql<number>`0`.mapWith(Number);
	const [row] = await client
		.select({
			totalItems: sql<number>`count(*)`.mapWith(Number),
			hiddenCount: sql<number>`coalesce(sum(case when (${hidden}) then 1 else 0 end), 0)`.mapWith(Number),
			movieCount: withTypeCounts ? movieSum : zero,
			tvShowCount: withTypeCounts ? tvShowSum : zero,
		})
		.from(playlistItems)
		.leftJoin(itemMetadata, eq(itemMetadata.id, playlistItems.metadataId))
		.leftJoin(movieMetadata, and(eq(movieMetadata.id, playlistItems.metadataId), eq(movieMetadata.type, "movie")))
		.leftJoin(episodes, eq(episodes.id, playlistItems.metadataId))
		.leftJoin(seasons, eq(seasons.id, episodes.seasonId))
		.leftJoin(showMetadata, eq(showMetadata.id, seasons.metadataId))
		.where(eq(playlistItems.playlistId, playlistId));
	const totals = row ?? { totalItems: 0, hiddenCount: 0, movieCount: 0, tvShowCount: 0 };

	return {
		totalItems: totals.totalItems,
		hiddenCount: totals.hiddenCount,
		counts: { movie: totals.movieCount, tv_show: totals.tvShowCount },
	};
}

/** Whether an enabled media file plays the item's title: through its joined movie row, or through a valid episode path. */
function playablePlaylistItem(): SQL<boolean> {
	const moviePlayable = sql`exists (select 1 from ${mediaFiles} where ${mediaFiles.movieId} = ${movies.id} and ${mediaFiles.isEnabled} = 1)`;
	const episodePlayable = sql`exists (select 1 from ${mediaFiles} where ${mediaFiles.episodeId} = ${episodes.id} and ${mediaFiles.isEnabled} = 1 and ${seasons.id} is not null and ${showMetadata.id} is not null)`;

	return sql<boolean>`case when (${moviePlayable}) or (${episodePlayable}) then 1 else 0 end`.mapWith(Boolean);
}

/**
 * Rows per `CASE` statement in {@link playlistItemsRepository.setPositions}.
 * SQLite evaluates the `WHEN` chain for every row, so a statement's cost
 * grows with rows × branches: measured per-row cost scales with the chunk
 * cap (a 2000-row update at the generic cap took ~12× the per-row time of
 * the ≤100-row shape, with no difference at or below 100 rows), as in
 * `updateManyFieldsById`.
 */
const CASE_UPDATE_CHUNK_SIZE = 100;

/** Collapses duplicate ids the way one `CASE` statement resolved them: the first position per id wins. */
function mergeDuplicatePositions(entries: readonly PlaylistItemPosition[]): PlaylistItemPosition[] {
	const byId = new Map<string, PlaylistItemPosition>();
	for (const entry of entries) {
		if (!byId.has(entry.id)) byId.set(entry.id, entry);
	}

	return [...byId.values()];
}

export const playlistItemsRepository = {
	/** Every item of one playlist in playlist order. Custom playlists are capped when items are added; the watchlist kind is not, so this read is unbounded for it. */
	async listByPlaylist(playlistId: string, tx?: DatabaseTransaction): Promise<PlaylistItemRow[]> {
		return await databaseFactory
			.getClient({ tx })
			.select()
			.from(playlistItems)
			.where(eq(playlistItems.playlistId, playlistId))
			.orderBy(asc(playlistItems.position), asc(playlistItems.id));
	},

	/**
	 * One page of the items a profile may see, in playlist order by default (or by save time when asked), with the
	 * visible total and the hidden count. Visibility is decided in SQL over the joined movie/episode title rows, so a
	 * page turn returns only the requested page instead of classifying the whole playlist; one hidden expression is
	 * shared by every aggregate and the page rows, and the totals aggregate carries the visible total and per-type
	 * counts unless a catalog filter narrows the counted rows.
	 */
	async findVisiblePage(
		playlistId: string,
		contentRatingPolicy: ContentRatingPolicyFilter | undefined,
		{
			offset,
			limit,
			tx,
			filters,
			sortBy,
			sortOrder,
		}: {
			offset: number;
			limit: number;
			tx?: DatabaseTransaction | undefined;
			filters?: PlaylistItemFilters | undefined;
			sortBy?: "position" | "addedAt" | undefined;
			sortOrder?: "asc" | "desc" | undefined;
		},
	): Promise<PlaylistItemPage> {
		const client = databaseFactory.getClient({ tx });
		const hidden = contentRatingPolicy ? hiddenPlaylistItem(contentRatingPolicy) : sql`0`;
		// The page-row filter conditions are generated once and reused by the filtered counts and the rows.
		const pageFilterConditions = catalogFilterConditions(client, filters, false);
		const hasTypeFilter = filters?.type !== undefined;
		// Judged on the generated conditions, so an empty `q` (condition `1 = 0`) still counts as a filter
		// while empty id lists, which generate none, take the unfiltered path. The generated conditions
		// hold exactly one entry for a present `type` filter, so excluding it leaves the other filters.
		const hasOtherFilters = pageFilterConditions.length > (hasTypeFilter ? 1 : 0);
		const visibleConditions = (ignoreType: boolean): SQL[] => {
			const conditions: SQL[] = [eq(playlistItems.playlistId, playlistId)];
			if (contentRatingPolicy) conditions.push(sql`not (${hidden})`);
			conditions.push(...(ignoreType ? catalogFilterConditions(client, filters, true) : pageFilterConditions));

			return conditions;
		};

		const filteredCounts = async (ignoreType: boolean): Promise<{ total: number; movie: number; tvShow: number }> => {
			const typeCase = itemType();
			const [row] = await client
				.select({
					total: sql<number>`count(*)`.mapWith(Number),
					movie: sql<number>`coalesce(sum(case when (${typeCase}) = 'movie' then 1 else 0 end), 0)`.mapWith(Number),
					tvShow: sql<number>`coalesce(sum(case when (${typeCase}) = 'tv_show' then 1 else 0 end), 0)`.mapWith(Number),
				})
				.from(playlistItems)
				.leftJoin(movieMetadata, and(eq(movieMetadata.id, playlistItems.metadataId), eq(movieMetadata.type, "movie")))
				.leftJoin(episodes, eq(episodes.id, playlistItems.metadataId))
				.leftJoin(seasons, eq(seasons.id, episodes.seasonId))
				.leftJoin(showMetadata, eq(showMetadata.id, seasons.metadataId))
				.leftJoin(itemMetadata, eq(itemMetadata.id, playlistItems.metadataId))
				.where(and(...visibleConditions(ignoreType)));

			return row ?? { total: 0, movie: 0, tvShow: 0 };
		};

		// The id tie-breaks in the same direction as the sort, so items saved in the same
		// second stay stably ordered across page turns and match the 1.6 client's comparator.
		let pageOrder: SQL[] = [asc(playlistItems.position), asc(playlistItems.id)];
		if (sortBy === "addedAt") {
			const bySaveTime = sortOrder === "desc" ? desc : asc;
			pageOrder = [bySaveTime(playlistItems.addedAt), bySaveTime(playlistItems.id)];
		}

		const [totals, filtered, typeCounts, rows] = await Promise.all([
			countVisibleAndHidden(client, playlistId, hidden, !hasOtherFilters),
			// With no catalog filter the totals aggregate already carries the visible total and the counts.
			hasOtherFilters || hasTypeFilter ? filteredCounts(false) : null,
			// Type-agnostic counts need their own aggregate only when another filter narrows them past the
			// totals aggregate; without one they are the totals counts, and without a `type` filter they
			// are the filtered counts.
			hasTypeFilter && hasOtherFilters ? filteredCounts(true) : null,
			client
				.select({
					id: playlistItems.id,
					playlistId: playlistItems.playlistId,
					metadataId: playlistItems.metadataId,
					position: playlistItems.position,
					addedAt: playlistItems.addedAt,
					playable: playablePlaylistItem(),
				})
				.from(playlistItems)
				.leftJoin(movieMetadata, and(eq(movieMetadata.id, playlistItems.metadataId), eq(movieMetadata.type, "movie")))
				.leftJoin(episodes, eq(episodes.id, playlistItems.metadataId))
				.leftJoin(seasons, eq(seasons.id, episodes.seasonId))
				.leftJoin(showMetadata, eq(showMetadata.id, seasons.metadataId))
				.leftJoin(movies, eq(movies.metadataId, movieMetadata.id))
				.where(and(...visibleConditions(false)))
				.orderBy(...pageOrder)
				.limit(limit)
				.offset(offset),
		]);

		let counts: PlaylistItemPage["counts"];
		if (typeCounts) {
			counts = { movie: typeCounts.movie, tv_show: typeCounts.tvShow };
		} else if (hasTypeFilter || !filtered) {
			counts = totals.counts;
		} else {
			counts = { movie: filtered.movie, tv_show: filtered.tvShow };
		}

		return {
			items: rows.map((row) => ({
				item: { id: row.id, playlistId: row.playlistId, metadataId: row.metadataId, position: row.position, addedAt: row.addedAt },
				playable: row.playable,
			})),
			total: filtered?.total ?? totals.totalItems - totals.hiddenCount,
			hiddenCount: totals.hiddenCount,
			counts,
		};
	},

	async countForPlaylist(playlistId: string, tx?: DatabaseTransaction): Promise<number> {
		return await databaseFactory.getClient({ tx }).$count(playlistItems, eq(playlistItems.playlistId, playlistId));
	},

	/** Item counts for many playlists in one grouped query per chunk. A playlist without items has no entry. */
	async countByPlaylistIds(playlistIds: readonly string[]): Promise<Map<string, number>> {
		const rows = await mapChunked([...playlistIds], async (ids) => {
			return await databaseFactory
				.getClient()
				.select({ playlistId: playlistItems.playlistId, total: count() })
				.from(playlistItems)
				.where(inArray(playlistItems.playlistId, ids))
				.groupBy(playlistItems.playlistId);
		});

		return new Map(rows.map((row) => [row.playlistId, row.total]));
	},

	async findInPlaylist(playlistId: string, itemId: string, tx?: DatabaseTransaction): Promise<PlaylistItemRow | undefined> {
		const [row] = await databaseFactory
			.getClient({ tx })
			.select()
			.from(playlistItems)
			.where(and(eq(playlistItems.id, itemId), eq(playlistItems.playlistId, playlistId)))
			.limit(1);

		return row;
	},

	async insert(values: PlaylistItemInsert, tx?: DatabaseTransaction): Promise<PlaylistItemRow> {
		const [row] = await databaseFactory.getClient({ tx }).insert(playlistItems).values(values).returning();
		if (!row) throw new DomainError("internal", "Playlist item was not stored", { code: "playlists.item_save_failed" });

		return row;
	},

	async delete(itemId: string, tx?: DatabaseTransaction): Promise<void> {
		await databaseFactory.getClient({ tx }).delete(playlistItems).where(eq(playlistItems.id, itemId));
	},

	/**
	 * Moves the given items by one fixed offset. A reorder uses it to lift the moving items past every position in use,
	 * so the final positions can be written without colliding with an item that has not moved.
	 */
	async shiftPositions(itemIds: readonly string[], offset: number, tx?: DatabaseTransaction): Promise<void> {
		await forEachChunked([...itemIds], async (ids) => {
			await databaseFactory
				.getClient({ tx })
				.update(playlistItems)
				.set({ position: sql`${playlistItems.position} + ${offset}` })
				.where(inArray(playlistItems.id, ids));
		});
	},

	/** Writes the final position of each item, one CASE statement per chunk. The caller guarantees every target position is free. */
	async setPositions(entries: readonly PlaylistItemPosition[], tx?: DatabaseTransaction): Promise<void> {
		if (entries.length === 0) return;

		const client = databaseFactory.getClient({ tx });
		// Duplicate resolution stays per `queryChunkSize` block, so a duplicate in
		// a later block still overwrites an earlier one exactly as the sequential
		// statements did; only the execution chunk shrinks. Merging first makes
		// the result independent of that smaller chunk. Inside a caller's
		// transaction every statement stays in it; otherwise each execution
		// chunk autocommits.
		await forEachChunked([...entries], async (block) => {
			for (const chunkEntries of chunk(mergeDuplicatePositions(block), CASE_UPDATE_CHUNK_SIZE)) {
				const branches = sql.join(
					chunkEntries.map((entry) => sql`WHEN ${entry.id} THEN ${entry.position}`),
					sql` `,
				);
				await client
					.update(playlistItems)
					.set({ position: sql`CASE ${playlistItems.id} ${branches} END` })
					.where(
						inArray(
							playlistItems.id,
							chunkEntries.map((entry) => entry.id),
						),
					);
			}
		});
	},

	/** The item holding one title in one playlist, when the playlist holds it. */
	async findByMetadataInPlaylist(playlistId: string, metadataId: string, tx?: DatabaseTransaction): Promise<PlaylistItemRow | undefined> {
		const [row] = await databaseFactory
			.getClient({ tx })
			.select()
			.from(playlistItems)
			.where(and(eq(playlistItems.playlistId, playlistId), eq(playlistItems.metadataId, metadataId)))
			.limit(1);

		return row;
	},

	/** The next free position at the end of a playlist; 0 for an empty one. The default list has no item cap, so this never lists its rows. */
	async nextPosition(playlistId: string, tx?: DatabaseTransaction): Promise<number> {
		const [row] = await databaseFactory
			.getClient({ tx })
			.select({ max: sql<number>`coalesce(max(${playlistItems.position}), -1)`.mapWith(Number) })
			.from(playlistItems)
			.where(eq(playlistItems.playlistId, playlistId));

		return (row?.max ?? -1) + 1;
	},

	/** Inserts the rows that are not stored yet and returns the stored ones. Ids are generated by the schema default. */
	async insertManyIgnoringDuplicates(values: readonly PlaylistItemInsert[], tx?: DatabaseTransaction): Promise<PlaylistItemRow[]> {
		if (values.length === 0) return [];

		return await mapChunked([...values], async (chunkValues) => {
			return await databaseFactory
				.getClient({ tx })
				.insert(playlistItems)
				.values([...chunkValues])
				.onConflictDoNothing()
				.returning();
		});
	},

	/** Removes the given titles from one playlist; returns the title ids actually removed. */
	async deleteByMetadataIds(playlistId: string, metadataIds: readonly string[], tx?: DatabaseTransaction): Promise<string[]> {
		if (metadataIds.length === 0) return [];

		const removed = await mapChunked([...metadataIds], async (chunkIds) => {
			return await databaseFactory
				.getClient({ tx })
				.delete(playlistItems)
				.where(and(eq(playlistItems.playlistId, playlistId), inArray(playlistItems.metadataId, chunkIds)))
				.returning({ metadataId: playlistItems.metadataId });
		});

		return removed.map((row) => row.metadataId);
	},

	/** Empties one playlist; returns the title ids it held. */
	async clearPlaylist(playlistId: string, tx?: DatabaseTransaction): Promise<string[]> {
		const removed = await databaseFactory
			.getClient({ tx })
			.delete(playlistItems)
			.where(eq(playlistItems.playlistId, playlistId))
			.returning({ metadataId: playlistItems.metadataId });

		return removed.map((row) => row.metadataId);
	},

	/** Whether any list of the profile removes watched titles automatically; the cheap gate before the wide progress read on completion. */
	async hasAutoRemoveWatchedPlaylist(profileId: string): Promise<boolean> {
		const [row] = await databaseFactory
			.getClient()
			.select({ one: sql`1` })
			.from(playlists)
			.where(and(eq(playlists.profileId, profileId), eq(playlists.autoRemoveWatched, true)))
			.limit(1);

		return row !== undefined;
	},

	/**
	 * Takes the given titles off every list of the profile whose auto-remove toggle is on.
	 * Used when a title is watched: the list itself decides, per list, whether watched titles leave it.
	 */
	async deleteWatchedFromAutoRemovePlaylists(profileId: string, metadataIds: readonly string[]): Promise<void> {
		if (metadataIds.length === 0) return;

		await forEachChunked([...metadataIds], async (chunkIds) => {
			const autoRemoveList = exists(
				databaseFactory
					.getClient()
					.select({ one: sql`1` })
					.from(playlists)
					.where(
						and(eq(playlists.id, playlistItems.playlistId), eq(playlists.profileId, profileId), eq(playlists.autoRemoveWatched, true)),
					),
			);
			await databaseFactory
				.getClient()
				.delete(playlistItems)
				.where(and(autoRemoveList, inArray(playlistItems.metadataId, chunkIds)));
		});
	},

	/** The subset of `metadataIds` on the profile's system default list. */
	async findDefaultListIds(profileId: string, metadataIds: readonly string[], tx?: DatabaseTransaction): Promise<Set<string>> {
		if (metadataIds.length === 0) return new Set();

		const rows = await mapChunked([...metadataIds], async (chunkIds) => {
			return await databaseFactory
				.getClient({ tx })
				.select({ metadataId: playlistItems.metadataId })
				.from(playlistItems)
				.innerJoin(playlists, eq(playlists.id, playlistItems.playlistId))
				.where(and(eq(playlists.profileId, profileId), eq(playlists.kind, "watchlist"), inArray(playlistItems.metadataId, chunkIds)));
		});

		return new Set(rows.map((row) => row.metadataId));
	},

	/** Profiles (with their owning user) that have this title on their default list. */
	async findDefaultListProfilesByMetadataId(metadataId: string): Promise<Array<{ profileId: string; userId: string }>> {
		return await databaseFactory
			.getClient()
			.selectDistinct({ profileId: playlists.profileId, userId: profiles.userId })
			.from(playlistItems)
			.innerJoin(playlists, eq(playlists.id, playlistItems.playlistId))
			.innerJoin(profiles, eq(profiles.id, playlists.profileId))
			.where(and(eq(playlistItems.metadataId, metadataId), eq(playlists.kind, "watchlist")));
	},
};

/**
 * Removes the rows the pending `playlist_items_playlist_metadata_unique`
 * index (1.6.0) would reject, so its generated migration (which must not be
 * edited) applies to a database that already holds them: a title repeated in
 * one playlist keeps its first position. Runs only while the index is
 * missing, so it acts once; the migration runner records the repair id.
 */
export const playlistItemsPreMigrationRepair: PreMigrationRepair = {
	id: "playlist_items_unique_dedupe_1_6_0",
	shouldRun: (db: Database): boolean => {
		const hasPlaylistItems = db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'playlist_items'").get();
		const hasPlaylistIndex = db
			.query("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = 'playlist_items_playlist_metadata_unique'")
			.get();

		return Boolean(hasPlaylistItems && !hasPlaylistIndex);
	},
	run: (db: Database): void => {
		db.run(
			"DELETE FROM playlist_items WHERE EXISTS (SELECT 1 FROM playlist_items AS earlier WHERE earlier.playlist_id = playlist_items.playlist_id AND earlier.metadata_id = playlist_items.metadata_id AND earlier.position < playlist_items.position)",
		);
	},
};
