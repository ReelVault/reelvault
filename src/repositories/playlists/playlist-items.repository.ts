import type { Database } from "bun:sqlite";
import { and, asc, count, eq, inArray, type SQL, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import type { PreMigrationRepair } from "@/integrations/drizzle-orm/database-migrations.runner";
import { forEachChunked, mapChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";
import { episodes } from "@/integrations/drizzle-orm/schemas/catalog/episodes.schema";
import { metadata } from "@/integrations/drizzle-orm/schemas/catalog/metadata.schema";
import { movies } from "@/integrations/drizzle-orm/schemas/catalog/movies.schema";
import { seasons } from "@/integrations/drizzle-orm/schemas/catalog/seasons.schema";
import { mediaFiles } from "@/integrations/drizzle-orm/schemas/media/media-files.schema";
import { playlistItems } from "@/integrations/drizzle-orm/schemas/playlists/playlist-items.schema";
import { buildContentRatingPolicyFilterFor, type ContentRatingPolicyFilter } from "@/repositories/catalog/metadata-filters.utils";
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
}

const movieMetadata = alias(metadata, "playlist_item_movie_metadata");
const showMetadata = alias(metadata, "playlist_item_show_metadata");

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

/** Item and hidden totals of one playlist; an unrestricted profile joins no title rows, since nothing is hidden. */
async function countVisibleAndHidden(
	client: DatabaseTransaction,
	playlistId: string,
	contentRatingPolicy: ContentRatingPolicyFilter | undefined,
): Promise<{ totalItems: number; hiddenCount: number }> {
	if (!contentRatingPolicy) {
		const [row] = await client
			.select({ totalItems: sql<number>`count(*)`.mapWith(Number) })
			.from(playlistItems)
			.where(eq(playlistItems.playlistId, playlistId));

		return { totalItems: row?.totalItems ?? 0, hiddenCount: 0 };
	}

	const [row] = await client
		.select({
			totalItems: sql<number>`count(*)`.mapWith(Number),
			hiddenCount: sql<number>`coalesce(sum(case when (${hiddenPlaylistItem(contentRatingPolicy)}) then 1 else 0 end), 0)`.mapWith(Number),
		})
		.from(playlistItems)
		.leftJoin(movieMetadata, and(eq(movieMetadata.id, playlistItems.metadataId), eq(movieMetadata.type, "movie")))
		.leftJoin(episodes, eq(episodes.id, playlistItems.metadataId))
		.leftJoin(seasons, eq(seasons.id, episodes.seasonId))
		.leftJoin(showMetadata, eq(showMetadata.id, seasons.metadataId))
		.where(eq(playlistItems.playlistId, playlistId));

	return row ?? { totalItems: 0, hiddenCount: 0 };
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
	/** Every item of one playlist in playlist order. A playlist holds at most MAX_PLAYLIST_ITEMS rows, so the read is bounded. */
	async listByPlaylist(playlistId: string, tx?: DatabaseTransaction): Promise<PlaylistItemRow[]> {
		return await databaseFactory
			.getClient({ tx })
			.select()
			.from(playlistItems)
			.where(eq(playlistItems.playlistId, playlistId))
			.orderBy(asc(playlistItems.position), asc(playlistItems.id));
	},

	/**
	 * One page of the items a profile may see, in playlist order, with the visible total and the hidden count.
	 * Visibility is decided in SQL over the joined movie/episode title rows, so a page turn returns only the
	 * requested page instead of classifying the whole playlist; the counts come from one aggregate over the
	 * playlist. An unrestricted profile joins no title rows for the counts, since nothing is hidden.
	 */
	async findVisiblePage(
		playlistId: string,
		contentRatingPolicy: ContentRatingPolicyFilter | undefined,
		offset: number,
		limit: number,
		tx?: DatabaseTransaction,
	): Promise<PlaylistItemPage> {
		const client = databaseFactory.getClient({ tx });
		const conditions: SQL[] = [eq(playlistItems.playlistId, playlistId)];
		if (contentRatingPolicy) conditions.push(sql`not (${hiddenPlaylistItem(contentRatingPolicy)})`);

		const [counts, rows] = await Promise.all([
			countVisibleAndHidden(client, playlistId, contentRatingPolicy),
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
				.where(and(...conditions))
				.orderBy(asc(playlistItems.position), asc(playlistItems.id))
				.limit(limit)
				.offset(offset),
		]);

		return {
			items: rows.map((row) => ({
				item: { id: row.id, playlistId: row.playlistId, metadataId: row.metadataId, position: row.position, addedAt: row.addedAt },
				playable: row.playable,
			})),
			total: counts.totalItems - counts.hiddenCount,
			hiddenCount: counts.hiddenCount,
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
