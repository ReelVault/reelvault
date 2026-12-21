import type { Playlist, PlaylistItem, PlaylistItemStatus } from "@reelvault/sdk/common";

import type { PlaylistItemRow } from "@/repositories/playlists/playlist-items.repository";
import type { PlaylistRow } from "@/repositories/playlists/playlists.repository";

export function toPlaylist(row: PlaylistRow, itemCount: number): Playlist {
	return {
		id: row.id,
		name: row.name,
		kind: row.kind,
		description: row.description,
		itemCount,
		autoRemoveWatched: row.autoRemoveWatched,
		createdAt: row.createdAt.toISOString(),
		updatedAt: row.updatedAt.toISOString(),
	};
}

export function toPlaylistItem(row: PlaylistItemRow, status: PlaylistItemStatus): PlaylistItem {
	return {
		id: row.id,
		metadataId: row.metadataId,
		position: row.position,
		status,
		addedAt: row.addedAt.toISOString(),
	};
}
