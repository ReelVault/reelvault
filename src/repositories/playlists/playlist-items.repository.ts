import { and, asc, count, eq, inArray, sql } from "drizzle-orm";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { forEachChunked, mapChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";
import { playlistItems } from "@/integrations/drizzle-orm/schemas/playlists/playlist-items.schema";
import { chunk } from "@/utils/array/array.utils";
import { DomainError } from "@/utils/errors/domain.errors";

export type PlaylistItemRow = typeof playlistItems.$inferSelect;
export type PlaylistItemInsert = typeof playlistItems.$inferInsert;

/** The position an item should hold once a reorder is saved. */
export interface PlaylistItemPosition {
	id: string;
	position: number;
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
