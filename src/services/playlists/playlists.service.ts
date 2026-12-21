import {
	type CreatePlaylistRequest,
	MAX_PLAYLISTS_PER_PROFILE,
	type PaginationQuery,
	type Playlist,
	type PlaylistPage,
	type SuccessResponse,
	type UpdatePlaylistRequest,
} from "@reelvault/sdk/common";

import { createPageResponse, resolvePageParams } from "@/integrations/drizzle-orm/query/pagination.utils";
import { playlistItemsRepository } from "@/repositories/playlists/playlist-items.repository";
import { playlistsRepository } from "@/repositories/playlists/playlists.repository";
import { unitOfWorkRepository } from "@/repositories/shared/unit-of-work.repository";
import { assertProfileId, DomainError } from "@/utils/errors/domain.errors";

import { requireOwnedPlaylist } from "./playlist.access";
import { toPlaylist } from "./playlist.mapper";

function normalizeName(name: string): string {
	const trimmed = name.trim();
	if (trimmed.length === 0) throw new DomainError("validation", "Playlist name must contain text", { code: "playlists.name_invalid" });

	return trimmed;
}

function normalizeDescription(description: string | null | undefined): string | null {
	const trimmed = description?.trim() ?? "";

	return trimmed.length === 0 ? null : trimmed;
}

/** One page of the profile's playlists. Each row carries how many items it holds, hidden ones included. */
export async function listPlaylists(profileId: string | undefined, query: PaginationQuery): Promise<PlaylistPage> {
	assertProfileId(profileId);
	const pagination = resolvePageParams(query, { defaultLimit: MAX_PLAYLISTS_PER_PROFILE, maxLimit: MAX_PLAYLISTS_PER_PROFILE });
	const [total, rows] = await Promise.all([
		playlistsRepository.countForProfile(profileId),
		playlistsRepository.listPage(profileId, pagination),
	]);
	const itemCounts = await playlistItemsRepository.countByPlaylistIds(rows.map((row) => row.id));

	return createPageResponse({
		total,
		pagination,
		data: rows.map((row) => toPlaylist(row, itemCounts.get(row.id) ?? 0)),
	});
}

/** One playlist of the profile with its item count; another profile's playlist is reported as missing. */
export async function getPlaylist(profileId: string | undefined, playlistId: string): Promise<Playlist> {
	assertProfileId(profileId);
	const playlist = await requireOwnedPlaylist(profileId, playlistId);

	return toPlaylist(playlist, await playlistItemsRepository.countForPlaylist(playlist.id));
}

/** Creates a playlist. The bound is checked inside the transaction, so two concurrent creates cannot both pass it. */
export async function createPlaylist(profileId: string | undefined, body: CreatePlaylistRequest): Promise<Playlist> {
	assertProfileId(profileId);
	const name = normalizeName(body.name);
	const description = normalizeDescription(body.description);

	return await unitOfWorkRepository.run(async (tx) => {
		const total = await playlistsRepository.countCustomForProfile(profileId, tx);
		if (total >= MAX_PLAYLISTS_PER_PROFILE) {
			throw new DomainError("conflict", "The profile already has the maximum number of playlists", {
				code: "playlists.limit_reached",
				params: { limit: MAX_PLAYLISTS_PER_PROFILE },
			});
		}

		const now = new Date();
		const row = await playlistsRepository.insert(
			{
				profileId,
				kind: "custom",
				name,
				description,
				autoRemoveWatched: body.autoRemoveWatched ?? true,
				createdAt: now,
				updatedAt: now,
			},
			tx,
		);

		return toPlaylist(row, 0);
	});
}

/**
 * Merge-patch of a playlist: renames a custom list and toggles remove-after-watched on any list.
 * The system default list has no name, so sending one for it is refused.
 */
export async function updatePlaylist(profileId: string | undefined, playlistId: string, body: UpdatePlaylistRequest): Promise<Playlist> {
	assertProfileId(profileId);
	const name = body.name === undefined ? undefined : normalizeName(body.name);

	return await unitOfWorkRepository.run(async (tx) => {
		const playlist = await requireOwnedPlaylist(profileId, playlistId, tx);
		if (name !== undefined && playlist.kind === "watchlist") {
			throw new DomainError("validation", "The default list has no name", { code: "playlists.name_invalid" });
		}

		const changes: { name?: string; autoRemoveWatched?: boolean; updatedAt: Date } = { updatedAt: new Date() };
		if (name !== undefined) changes.name = name;
		if (body.autoRemoveWatched !== undefined) changes.autoRemoveWatched = body.autoRemoveWatched;
		const row = await playlistsRepository.update(playlist.id, changes, tx);
		const itemCount = await playlistItemsRepository.countForPlaylist(playlist.id, tx);

		return toPlaylist(row, itemCount);
	});
}

export async function renamePlaylist(profileId: string | undefined, playlistId: string, body: { name: string }): Promise<Playlist> {
	return await updatePlaylist(profileId, playlistId, { name: body.name });
}

/** Deletes the playlist and its items. The titles it referred to stay in the library. The system default list cannot be deleted. */
export async function deletePlaylist(profileId: string | undefined, playlistId: string): Promise<SuccessResponse> {
	assertProfileId(profileId);
	const playlist = await requireOwnedPlaylist(profileId, playlistId);
	if (playlist.kind === "watchlist") {
		throw new DomainError("conflict", "The default list cannot be deleted", { code: "playlists.default_not_deletable" });
	}
	await playlistsRepository.delete(playlist.id);

	return { success: true };
}

export const playlistsService = {
	list: listPlaylists,
	get: getPlaylist,
	create: createPlaylist,
	rename: renamePlaylist,
	update: updatePlaylist,
	remove: deletePlaylist,
};
