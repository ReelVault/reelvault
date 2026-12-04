import type { schema } from "@/integrations/drizzle-orm/database.schema";

export type PlaylistSeed = typeof schema.playlists.$inferInsert;

/** A playlist row of one profile, created and last changed at the given instant. */
export function playlistSeed(id: string, profileId: string, name: string, createdAt: string): PlaylistSeed {
	return { id, profileId, name, description: null, createdAt: new Date(createdAt), updatedAt: new Date(createdAt) };
}
