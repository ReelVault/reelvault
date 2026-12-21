import { and, asc, count, eq, sql } from "drizzle-orm";

import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { playlistItems } from "@/integrations/drizzle-orm/schemas/playlists/playlist-items.schema";
import { playlists } from "@/integrations/drizzle-orm/schemas/playlists/playlists.schema";
import { profiles } from "@/integrations/drizzle-orm/schemas/users/profiles.schema";
import { watchlist } from "@/integrations/drizzle-orm/schemas/users/watchlist.schema";

/**
 * Reads behind the watchlist → default-list data migration. The `watchlist` table is frozen
 * (read-only) for the 1.6 compat horizon, so this reader is its only remaining consumer; it is
 * not the deleted watchlist repository — it answers only the copy's three questions.
 */
export const watchlistCopyReader = {
	/** One page of profile ids in stable order, the pagination unit of the copy. */
	async findProfileIdsPage(tx: DatabaseTransaction, offset: number, limit: number): Promise<string[]> {
		const rows = await tx.select({ id: profiles.id }).from(profiles).orderBy(asc(profiles.id)).limit(limit).offset(offset);

		return rows.map((row) => row.id);
	},

	/** One profile's frozen watchlist rows in the order they were saved. */
	async findWatchlistRows(tx: DatabaseTransaction, profileId: string): Promise<Array<{ metadataId: string; createdAt: Date }>> {
		return await tx
			.select({ metadataId: watchlist.metadataId, createdAt: watchlist.createdAt })
			.from(watchlist)
			.where(eq(watchlist.profileId, profileId))
			.orderBy(asc(watchlist.createdAt), asc(watchlist.id));
	},

	/** The title ids one playlist already holds. */
	async findItemMetadataIds(tx: DatabaseTransaction, playlistId: string): Promise<string[]> {
		const rows = await tx
			.select({ metadataId: playlistItems.metadataId })
			.from(playlistItems)
			.where(eq(playlistItems.playlistId, playlistId));

		return rows.map((row) => row.metadataId);
	},

	async countProfiles(tx: DatabaseTransaction): Promise<number> {
		const [row] = await tx.select({ total: count() }).from(profiles);

		return row?.total ?? 0;
	},

	async countDefaultLists(tx: DatabaseTransaction): Promise<number> {
		const [row] = await tx.select({ total: count() }).from(playlists).where(eq(playlists.kind, "watchlist"));

		return row?.total ?? 0;
	},

	/** Frozen watchlist rows per profile. */
	async countWatchlistByProfile(tx: DatabaseTransaction): Promise<Map<string, number>> {
		const rows = await tx
			.select({ profileId: watchlist.profileId, total: sql<number>`count(*)`.mapWith(Number) })
			.from(watchlist)
			.groupBy(watchlist.profileId);

		return new Map(rows.map((row) => [row.profileId, row.total]));
	},

	/** Default-list items per profile that match a frozen watchlist title of the same profile. */
	async countCopiedByProfile(tx: DatabaseTransaction): Promise<Map<string, number>> {
		const rows = await tx
			.select({ profileId: playlists.profileId, total: sql<number>`count(*)`.mapWith(Number) })
			.from(playlistItems)
			.innerJoin(playlists, eq(playlists.id, playlistItems.playlistId))
			.innerJoin(watchlist, and(eq(watchlist.profileId, playlists.profileId), eq(watchlist.metadataId, playlistItems.metadataId)))
			.where(eq(playlists.kind, "watchlist"))
			.groupBy(playlists.profileId);

		return new Map(rows.map((row) => [row.profileId, row.total]));
	},
};
