import {
	type CreatePlaylistRequest,
	MAX_PLAYLISTS_PER_PROFILE,
	type PaginationQuery,
	type Playlist,
	type PlaylistPage,
	type RenamePlaylistRequest,
	type SuccessResponse,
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
		const total = await playlistsRepository.countForProfile(profileId, tx);
		if (total >= MAX_PLAYLISTS_PER_PROFILE) {
			throw new DomainError("conflict", "The profile already has the maximum number of playlists", {
				code: "playlists.limit_reached",
				params: { limit: MAX_PLAYLISTS_PER_PROFILE },
			});
		}

		const now = new Date();
		const row = await playlistsRepository.insert({ profileId, name, description, createdAt: now, updatedAt: now }, tx);

		return toPlaylist(row, 0);
	});
}

export async function renamePlaylist(profileId: string | undefined, playlistId: string, body: RenamePlaylistRequest): Promise<Playlist> {
	assertProfileId(profileId);
	const name = normalizeName(body.name);

	return await unitOfWorkRepository.run(async (tx) => {
		const playlist = await requireOwnedPlaylist(profileId, playlistId, tx);
		const row = await playlistsRepository.update(playlist.id, { name, updatedAt: new Date() }, tx);
		const itemCount = await playlistItemsRepository.countForPlaylist(playlist.id, tx);

		return toPlaylist(row, itemCount);
	});
}

/** Deletes the playlist and its items. The titles it referred to stay in the library. */
export async function deletePlaylist(profileId: string | undefined, playlistId: string): Promise<SuccessResponse> {
	assertProfileId(profileId);
	const playlist = await requireOwnedPlaylist(profileId, playlistId);
	await playlistsRepository.delete(playlist.id);

	return { success: true };
}

export const playlistsService = {
	list: listPlaylists,
	get: getPlaylist,
	create: createPlaylist,
	rename: renamePlaylist,
	remove: deletePlaylist,
};
