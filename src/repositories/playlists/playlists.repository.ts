import { and, asc, eq } from "drizzle-orm";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { playlists } from "@/integrations/drizzle-orm/schemas/playlists/playlists.schema";
import { DomainError } from "@/utils/errors/domain.errors";

export type PlaylistRow = typeof playlists.$inferSelect;
export type PlaylistInsert = typeof playlists.$inferInsert;
export type PlaylistChanges = Partial<PlaylistInsert>;

export const playlistsRepository = {
	async countForProfile(profileId: string, tx?: DatabaseTransaction): Promise<number> {
		return await databaseFactory.getClient({ tx }).$count(playlists, eq(playlists.profileId, profileId));
	},

	/** One page of a profile's playlists, oldest first. The id breaks ties so no row repeats or disappears between pages. */
	async listPage(profileId: string, { limit, offset }: { limit: number; offset: number }): Promise<PlaylistRow[]> {
		return await databaseFactory
			.getClient()
			.select()
			.from(playlists)
			.where(eq(playlists.profileId, profileId))
			.orderBy(asc(playlists.createdAt), asc(playlists.id))
			.limit(limit)
			.offset(offset);
	},

	/** The playlist when the profile owns it. Another profile's playlist reads as absent. */
	async findForProfile(profileId: string, playlistId: string, tx?: DatabaseTransaction): Promise<PlaylistRow | undefined> {
		const [row] = await databaseFactory
			.getClient({ tx })
			.select()
			.from(playlists)
			.where(and(eq(playlists.id, playlistId), eq(playlists.profileId, profileId)))
			.limit(1);

		return row;
	},

	async insert(values: PlaylistInsert, tx?: DatabaseTransaction): Promise<PlaylistRow> {
		const [row] = await databaseFactory.getClient({ tx }).insert(playlists).values(values).returning();
		if (!row) throw new DomainError("internal", "Playlist was not stored", { code: "playlists.save_failed" });

		return row;
	},

	async update(id: string, changes: PlaylistChanges, tx?: DatabaseTransaction): Promise<PlaylistRow> {
		const [row] = await databaseFactory.getClient({ tx }).update(playlists).set(changes).where(eq(playlists.id, id)).returning();
		if (!row) throw new DomainError("internal", "Playlist was not stored", { code: "playlists.save_failed" });

		return row;
	},

	/** Removes the playlist. Its items go with it through the foreign key; the titles they referred to stay in the library. */
	async delete(id: string, tx?: DatabaseTransaction): Promise<void> {
		await databaseFactory.getClient({ tx }).delete(playlists).where(eq(playlists.id, id));
	},
};
