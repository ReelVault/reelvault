import type {
	ClearDefaultListResponse,
	DefaultListBulkResponse,
	DefaultListMembership,
	Playlist,
	PlaylistItem,
	PlaylistItemsQuery,
	PlaylistItemsResponse,
	SuccessResponse,
} from "@reelvault/sdk/common";
import { isUniqueConflict } from "@/integrations/drizzle-orm/query/upsert-by-identity.writer";
import { playlistItemsRepository } from "@/repositories/playlists/playlist-items.repository";
import { type PlaylistRow, playlistsRepository } from "@/repositories/playlists/playlists.repository";
import { unitOfWorkRepository } from "@/repositories/shared/unit-of-work.repository";
import { invalidateProfileCaches } from "@/services/users/profiles/cache-invalidation.cache";
import { assertMetadataExists } from "@/services/users/profiles/metadata-existence.utils";
import { assertTitlesAllowedForProfile } from "@/services/users/ratings/content-rating.service";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { unique } from "@/utils/array/array.utils";
import { assertProfileId } from "@/utils/errors/domain.errors";
import { toPlaylist, toPlaylistItem } from "./playlist.mapper";
import { listPlaylistItemsForPlaylist, requireAddableTitle } from "./playlist-items.service";

/** The profile's system default list, created empty when the profile has none yet: the list always exists. */
async function requireDefaultList(profileId: string): Promise<PlaylistRow> {
	return await playlistsRepository.ensureDefaultForProfile(profileId);
}

function publishDefaultListChanged(
	profileId: string,
	playlistId: string,
	metadataIds: readonly string[],
	action: "added" | "removed" | "cleared",
): void {
	if (metadataIds.length === 0) return;
	pluginEventBus.publish("playlist.changed", { profileId, playlistId, metadataIds: [...metadataIds], action });
}

/** The active profile's system default list with its item count. */
export async function getDefaultList(profileId: string | undefined): Promise<Playlist> {
	assertProfileId(profileId);
	const playlist = await requireDefaultList(profileId);

	return toPlaylist(playlist, await playlistItemsRepository.countForPlaylist(playlist.id));
}

/** One page of the default list's items, with the same filters, cards and per-type totals as any playlist's. */
export async function listDefaultItems(profileId: string | undefined, query: PlaylistItemsQuery): Promise<PlaylistItemsResponse> {
	assertProfileId(profileId);
	const playlist = await requireDefaultList(profileId);

	return await listPlaylistItemsForPlaylist(profileId, playlist, query);
}

/**
 * Puts a title on the default list. Idempotent like the former watchlist add: a title already on the
 * list answers with its existing item and changes nothing.
 */
export async function addToDefaultList(profileId: string | undefined, metadataId: string): Promise<PlaylistItem> {
	assertProfileId(profileId);

	let outcome: { item: PlaylistItem; inserted: boolean; playlistId: string };
	try {
		outcome = await unitOfWorkRepository.run(
			async (tx) => {
				const title = await requireAddableTitle(profileId, metadataId, tx);
				const status = title.playable ? "playable" : "unavailable";
				const playlist = await playlistsRepository.ensureDefaultForProfile(profileId, tx);
				const existing = await playlistItemsRepository.findByMetadataInPlaylist(playlist.id, metadataId, tx);
				if (existing) return { item: toPlaylistItem(existing, status), inserted: false, playlistId: playlist.id };

				const now = new Date();
				const row = await playlistItemsRepository.insert(
					{
						playlistId: playlist.id,
						metadataId,
						position: await playlistItemsRepository.nextPosition(playlist.id, tx),
						addedAt: now,
					},
					tx,
				);
				await playlistsRepository.update(playlist.id, { updatedAt: now }, tx);

				return { item: toPlaylistItem(row, status), inserted: true, playlistId: playlist.id };
			},
			{ immediate: true },
		);
	} catch (error) {
		// A concurrent add of the same title won the unique (playlist, title) index: answer with its item.
		if (!isUniqueConflict(error)) throw error;
		const playlist = await requireDefaultList(profileId);
		const existing = await playlistItemsRepository.findByMetadataInPlaylist(playlist.id, metadataId);
		if (!existing) throw error;
		const title = await requireAddableTitle(profileId, metadataId);

		return toPlaylistItem(existing, title.playable ? "playable" : "unavailable");
	}

	if (outcome.inserted) {
		invalidateProfileCaches(profileId);
		publishDefaultListChanged(profileId, outcome.playlistId, [metadataId], "added");
	}

	return outcome.item;
}

/** Takes a title off the default list by its title id. Removing a title that is not on the list changes nothing. */
export async function removeFromDefaultList(profileId: string | undefined, metadataId: string): Promise<SuccessResponse> {
	assertProfileId(profileId);

	const outcome = await unitOfWorkRepository.run(async (tx) => {
		const playlist = await playlistsRepository.ensureDefaultForProfile(profileId, tx);
		const removed = await playlistItemsRepository.deleteByMetadataIds(playlist.id, [metadataId], tx);
		if (removed.length > 0) await playlistsRepository.update(playlist.id, { updatedAt: new Date() }, tx);

		return { removed, playlistId: playlist.id };
	});

	if (outcome.removed.length > 0) {
		invalidateProfileCaches(profileId);
		publishDefaultListChanged(profileId, outcome.playlistId, outcome.removed, "removed");
	}

	return { success: true };
}

/**
 * Puts titles on the default list. An unknown or policy-hidden title rejects the whole request before
 * anything is written, so a stale id cannot leave the batch half applied. Titles already on the list
 * are skipped and do not count as added.
 */
export async function bulkAddToDefaultList(
	profileId: string | undefined,
	metadataIds: readonly string[],
): Promise<DefaultListBulkResponse> {
	assertProfileId(profileId);
	const ids = unique(metadataIds);

	const outcome = await unitOfWorkRepository.run(
		async (tx) => {
			await assertMetadataExists(ids, tx);
			await assertTitlesAllowedForProfile(profileId, ids, tx);
			const playlist = await playlistsRepository.ensureDefaultForProfile(profileId, tx);
			const now = new Date();
			const start = await playlistItemsRepository.nextPosition(playlist.id, tx);
			const inserted = await playlistItemsRepository.insertManyIgnoringDuplicates(
				ids.map((metadataId, index) => ({ playlistId: playlist.id, metadataId, position: start + index, addedAt: now })),
				tx,
			);
			if (inserted.length > 0) await playlistsRepository.update(playlist.id, { updatedAt: now }, tx);

			return { insertedIds: inserted.map((row) => row.metadataId), playlistId: playlist.id };
		},
		{ immediate: true },
	);

	if (outcome.insertedIds.length > 0) {
		invalidateProfileCaches(profileId);
		publishDefaultListChanged(profileId, outcome.playlistId, outcome.insertedIds, "added");
	}

	return { success: true as const, added: outcome.insertedIds.length, removed: 0 };
}

/** Takes titles off the default list. Titles that are not on it do not count as removed. */
export async function bulkRemoveFromDefaultList(
	profileId: string | undefined,
	metadataIds: readonly string[],
): Promise<DefaultListBulkResponse> {
	assertProfileId(profileId);

	const outcome = await unitOfWorkRepository.run(async (tx) => {
		const playlist = await playlistsRepository.ensureDefaultForProfile(profileId, tx);
		const removed = await playlistItemsRepository.deleteByMetadataIds(playlist.id, unique(metadataIds), tx);
		if (removed.length > 0) await playlistsRepository.update(playlist.id, { updatedAt: new Date() }, tx);

		return { removed, playlistId: playlist.id };
	});

	if (outcome.removed.length > 0) {
		invalidateProfileCaches(profileId);
		publishDefaultListChanged(profileId, outcome.playlistId, outcome.removed, "removed");
	}

	return { success: true as const, added: 0, removed: outcome.removed.length };
}

/** Empties the default list of the active profile; the list itself stays. */
export async function clearDefaultList(profileId: string | undefined): Promise<ClearDefaultListResponse> {
	assertProfileId(profileId);

	const outcome = await unitOfWorkRepository.run(async (tx) => {
		const playlist = await playlistsRepository.ensureDefaultForProfile(profileId, tx);
		const removed = await playlistItemsRepository.clearPlaylist(playlist.id, tx);
		if (removed.length > 0) await playlistsRepository.update(playlist.id, { updatedAt: new Date() }, tx);

		return { removed, playlistId: playlist.id };
	});

	if (outcome.removed.length > 0) {
		invalidateProfileCaches(profileId);
		publishDefaultListChanged(profileId, outcome.playlistId, outcome.removed, "cleared");
	}

	return { success: true as const, removed: outcome.removed.length };
}

/** Whether a title is on the active profile's default list. */
export async function isInDefaultList(profileId: string | undefined, metadataId: string): Promise<DefaultListMembership> {
	assertProfileId(profileId);
	const found = await playlistItemsRepository.findDefaultListIds(profileId, [metadataId]);

	return { inDefaultList: found.has(metadataId) };
}

export const defaultListService = {
	get: getDefaultList,
	listItems: listDefaultItems,
	add: addToDefaultList,
	remove: removeFromDefaultList,
	bulkAdd: bulkAddToDefaultList,
	bulkRemove: bulkRemoveFromDefaultList,
	clear: clearDefaultList,
	isIn: isInDefaultList,
};
