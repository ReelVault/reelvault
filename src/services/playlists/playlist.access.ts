import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { type PlaylistRow, playlistsRepository } from "@/repositories/playlists/playlists.repository";
import { DomainError } from "@/utils/errors/domain.errors";

/**
 * The playlist when the profile owns it. Another profile's playlist is reported as missing, so its existence is never
 * revealed.
 */
export async function requireOwnedPlaylist(profileId: string, playlistId: string, tx?: DatabaseTransaction): Promise<PlaylistRow> {
	const playlist = await playlistsRepository.findForProfile(profileId, playlistId, tx);
	if (playlist) return playlist;

	throw new DomainError("not_found", "Playlist was not found", { code: "playlists.not_found", params: { playlistId } });
}
