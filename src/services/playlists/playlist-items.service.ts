import {
	type AddPlaylistItemRequest,
	MAX_PLAYLIST_ITEMS,
	type PaginationQuery,
	type PlaylistItem,
	type PlaylistItemsResponse,
	type ReorderPlaylistItemsRequest,
	type SuccessResponse,
} from "@reelvault/sdk/common";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { createPageResponse, resolvePageParams } from "@/integrations/drizzle-orm/query/pagination.utils";
import { isUniqueConflict } from "@/integrations/drizzle-orm/query/upsert-by-identity.writer";
import { type PlaylistItemInsert, type PlaylistItemRow, playlistItemsRepository } from "@/repositories/playlists/playlist-items.repository";
import { type PlaylistTitle, playlistTitlesReader } from "@/repositories/playlists/playlist-titles.reader";
import { playlistsRepository } from "@/repositories/playlists/playlists.repository";
import { unitOfWorkRepository } from "@/repositories/shared/unit-of-work.repository";
import { resolveProfilePolicy } from "@/services/users/profiles/profile-policy.service";
import { assertProfileId, DomainError } from "@/utils/errors/domain.errors";
import { requireOwnedPlaylist } from "./playlist.access";
import { toPlaylistItem } from "./playlist.mapper";
import { planVisibleReorder } from "./playlist-reorder.utils";
import { classifyPlaylistItem, type PlaylistItemVisibility } from "./playlist-visibility.utils";

/** Page size when a client sends no `limit`. */
export const DEFAULT_ITEM_PAGE_LIMIT = 100;

interface ClassifiedItem {
	item: PlaylistItemRow;
	visibility: PlaylistItemVisibility;
}

/** The first position after every position in use. An empty playlist starts at 0. */
function nextFreePosition(items: readonly PlaylistItemRow[]): number {
	let next = 0;
	for (const item of items) next = Math.max(next, item.position + 1);

	return next;
}

/** Every item with its visibility to the profile, in the order given. Two reads cover the whole list, whatever its size. */
async function classifyItems(profileId: string, items: readonly PlaylistItemRow[], tx?: DatabaseTransaction): Promise<ClassifiedItem[]> {
	const policy = await resolveProfilePolicy(profileId);
	const titles = await playlistTitlesReader.findByIds(
		items.map((item) => item.metadataId),
		tx,
	);

	return items.map((item) => ({ item, visibility: classifyPlaylistItem(titles.get(item.metadataId), policy) }));
}

/** The item when the profile may see it. A hidden item reads as missing, so a write cannot confirm an item the list hides. */
async function requireVisibleItem(
	profileId: string,
	playlistId: string,
	itemId: string,
	tx: DatabaseTransaction,
): Promise<PlaylistItemRow> {
	const item = await playlistItemsRepository.findInPlaylist(playlistId, itemId, tx);
	if (item) {
		const [classified] = await classifyItems(profileId, [item], tx);
		if (classified && classified.visibility !== "hidden") return classified.item;
	}

	throw new DomainError("not_found", "Playlist item was not found", { code: "playlists.item_not_found", params: { itemId } });
}

/**
 * The title an item may be added for. A title the catalog lacks, a series, and a title the profile's rating ceiling
 * hides all read as missing, so a write cannot confirm a title that the reads would hide.
 */
async function requireAddableTitle(profileId: string, metadataId: string): Promise<PlaylistTitle> {
	const policy = await resolveProfilePolicy(profileId);
	const title = (await playlistTitlesReader.findByIds([metadataId])).get(metadataId);
	if (title && classifyPlaylistItem(title, policy) !== "hidden") return title;

	throw new DomainError("not_found", "Title was not found", { code: "playlists.title_not_found", params: { metadataId } });
}

/**
 * One page of a playlist's items in playlist order. `total` counts the visible items; `hiddenCount` counts the items
 * the profile's rating ceiling keeps out of the list.
 */
export async function listPlaylistItems(
	profileId: string | undefined,
	playlistId: string,
	query: PaginationQuery,
): Promise<PlaylistItemsResponse> {
	assertProfileId(profileId);
	const playlist = await requireOwnedPlaylist(profileId, playlistId);
	const pagination = resolvePageParams(query, { defaultLimit: DEFAULT_ITEM_PAGE_LIMIT, maxLimit: MAX_PLAYLIST_ITEMS });
	const classified = await classifyItems(profileId, await playlistItemsRepository.listByPlaylist(playlist.id));
	const visible = classified.filter((entry) => entry.visibility !== "hidden");
	const page = visible.slice(pagination.offset, pagination.offset + pagination.limit);

	return {
		...createPageResponse({
			total: visible.length,
			pagination,
			data: page.map((entry) => toPlaylistItem(entry.item, entry.visibility === "playable" ? "playable" : "unavailable")),
		}),
		hiddenCount: classified.length - visible.length,
	};
}

/** Stores the item. A title the playlist already holds conflicts on the unique (playlist, title) index and is refused. */
async function insertPlaylistItem(values: PlaylistItemInsert, tx: DatabaseTransaction): Promise<PlaylistItemRow> {
	try {
		return await playlistItemsRepository.insert(values, tx);
	} catch (error) {
		if (!isUniqueConflict(error)) throw error;

		throw new DomainError("conflict", "The title is already in this playlist", {
			code: "playlists.item_duplicate",
			params: { metadataId: values.metadataId },
			cause: error,
		});
	}
}

/**
 * Adds a title to the end of the playlist. The item bound is checked inside the transaction, so two concurrent adds
 * cannot both pass it.
 */
export async function addPlaylistItem(
	profileId: string | undefined,
	playlistId: string,
	body: AddPlaylistItemRequest,
): Promise<PlaylistItem> {
	assertProfileId(profileId);
	// awaits: sequential — the playlist must be owned before its title is checked, so a foreign playlist reports missing first
	const playlist = await requireOwnedPlaylist(profileId, playlistId);
	const title = await requireAddableTitle(profileId, body.metadataId);

	return await unitOfWorkRepository.run(async (tx) => {
		const items = await playlistItemsRepository.listByPlaylist(playlist.id, tx);
		if (items.length >= MAX_PLAYLIST_ITEMS) {
			throw new DomainError("conflict", "The playlist already holds the maximum number of items", {
				code: "playlists.item_limit_reached",
				params: { limit: MAX_PLAYLIST_ITEMS },
			});
		}

		const now = new Date();
		const row = await insertPlaylistItem(
			{ playlistId: playlist.id, metadataId: body.metadataId, position: nextFreePosition(items), addedAt: now },
			tx,
		);
		await playlistsRepository.update(playlist.id, { updatedAt: now }, tx);

		return toPlaylistItem(row, title.playable ? "playable" : "unavailable");
	});
}

/** Removes one item. The title it referred to stays in the library. */
export async function removePlaylistItem(profileId: string | undefined, playlistId: string, itemId: string): Promise<SuccessResponse> {
	assertProfileId(profileId);

	return await unitOfWorkRepository.run(async (tx) => {
		const playlist = await requireOwnedPlaylist(profileId, playlistId, tx);
		const item = await requireVisibleItem(profileId, playlist.id, itemId, tx);
		await playlistItemsRepository.delete(item.id, tx);
		await playlistsRepository.update(playlist.id, { updatedAt: new Date() }, tx);

		return { success: true };
	});
}

/**
 * Saves the order the client sent. The visible items take the visible positions in the new order, and hidden items
 * keep theirs. Two writes keep the (playlist, position) index unique: the moving items are first lifted past every
 * position in use, then each takes its final slot.
 */
export async function reorderPlaylistItems(
	profileId: string | undefined,
	playlistId: string,
	body: ReorderPlaylistItemsRequest,
): Promise<SuccessResponse> {
	assertProfileId(profileId);

	return await unitOfWorkRepository.run(async (tx) => {
		const playlist = await requireOwnedPlaylist(profileId, playlistId, tx);
		const items = await playlistItemsRepository.listByPlaylist(playlist.id, tx);
		const visible = (await classifyItems(profileId, items, tx)).filter((entry) => entry.visibility !== "hidden");
		const moves = planVisibleReorder(
			visible.map((entry) => ({ id: entry.item.id, position: entry.item.position })),
			body.itemIds,
		);

		if (moves.length > 0) {
			await playlistItemsRepository.shiftPositions(
				moves.map((move) => move.id),
				nextFreePosition(items),
				tx,
			);
			await playlistItemsRepository.setPositions(moves, tx);
			await playlistsRepository.update(playlist.id, { updatedAt: new Date() }, tx);
		}

		return { success: true };
	});
}

export const playlistItemsService = {
	list: listPlaylistItems,
	add: addPlaylistItem,
	remove: removePlaylistItem,
	reorder: reorderPlaylistItems,
};
