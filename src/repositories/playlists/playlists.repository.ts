import { and, asc, eq } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { isUniqueConflict } from "@/integrations/drizzle-orm/query/upsert-by-identity.writer";
import { playlists } from "@/integrations/drizzle-orm/schemas/playlists/playlists.schema";
import { DomainError } from "@/utils/errors/domain.errors";

export type PlaylistRow = typeof playlists.$inferSelect;
export type PlaylistInsert = typeof playlists.$inferInsert;
export type PlaylistChanges = Partial<PlaylistInsert>;

export const playlistsRepository = {
	async countForProfile(profileId: string, tx?: DatabaseTransaction): Promise<number> {
		return await databaseFactory.getClient({ tx }).$count(playlists, eq(playlists.profileId, profileId));
	},

	/** Custom playlists of the profile; the system default list does not count against the per-profile limit. */
	async countCustomForProfile(profileId: string, tx?: DatabaseTransaction): Promise<number> {
		return await databaseFactory.getClient({ tx }).$count(playlists, and(eq(playlists.profileId, profileId), eq(playlists.kind, "custom")));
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

	/** The profile's system default list (`kind = 'watchlist'`), when it has been created. */
	async findDefaultForProfile(profileId: string, tx?: DatabaseTransaction): Promise<PlaylistRow | undefined> {
		const [row] = await databaseFactory
			.getClient({ tx })
			.select()
			.from(playlists)
			.where(and(eq(playlists.profileId, profileId), eq(playlists.kind, "watchlist")))
			.limit(1);

		return row;
	},

	/**
	 * The profile's default list, created (empty, unnamed, auto-remove on) when the profile has none yet.
	 * The partial unique index arbitrates a concurrent create: the loser re-reads the winner's row.
	 */
	async ensureDefaultForProfile(profileId: string, tx?: DatabaseTransaction): Promise<PlaylistRow> {
		const findDefault = async (): Promise<PlaylistRow | undefined> => {
			const [row] = await databaseFactory
				.getClient({ tx })
				.select()
				.from(playlists)
				.where(and(eq(playlists.profileId, profileId), eq(playlists.kind, "watchlist")))
				.limit(1);

			return row;
		};

		const existing = await findDefault();
		if (existing) return existing;

		const now = new Date();
		try {
			const [row] = await databaseFactory
				.getClient({ tx })
				.insert(playlists)
				.values({ profileId, kind: "watchlist", name: null, description: null, autoRemoveWatched: true, createdAt: now, updatedAt: now })
				.returning();
			if (!row) throw new DomainError("internal", "Playlist was not stored", { code: "playlists.save_failed" });

			return row;
		} catch (error) {
			if (!isUniqueConflict(error)) throw error;

			const raced = await findDefault();
			if (raced) return raced;

			throw error;
		}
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
