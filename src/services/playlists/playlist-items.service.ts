import {
	type AddPlaylistItemRequest,
	MAX_PLAYLIST_ITEMS,
	PLAYLIST_ITEM_INCLUDES,
	PLAYLIST_REORDER_MAX_ITEMS,
	type PlaylistItem,
	type PlaylistItemsQuery,
	type PlaylistItemsResponse,
	type ReorderPlaylistItemsRequest,
	type SuccessResponse,
} from "@reelvault/sdk/common";

import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { createPageResponse, resolvePageParams } from "@/integrations/drizzle-orm/query/pagination.utils";
import { parseCommaSeparated } from "@/integrations/drizzle-orm/query/parsing/filtering.parser";
import { isUniqueConflict } from "@/integrations/drizzle-orm/query/upsert-by-identity.writer";
import {
	type PlaylistItemFilters,
	type PlaylistItemInsert,
	type PlaylistItemRow,
	playlistItemsRepository,
} from "@/repositories/playlists/playlist-items.repository";
import { type PlaylistTitle, playlistTitlesReader } from "@/repositories/playlists/playlist-titles.reader";
import { type PlaylistRow, playlistsRepository } from "@/repositories/playlists/playlists.repository";
import { unitOfWorkRepository } from "@/repositories/shared/unit-of-work.repository";
import { metadataService } from "@/services/catalog/metadata/metadata.service";
import { withMetadataState } from "@/services/catalog/metadata/records/metadata-state.reader";
import { resolveProfilePolicy } from "@/services/users/profiles/profile-policy.service";
import { contentRatingPolicyForProfile } from "@/services/users/ratings/content-rating.service";
import { assertProfileId, DomainError } from "@/utils/errors/domain.errors";
import { coerceBoolean } from "@/utils/types/type.utils";

import { planVisibleReorder } from "./playlist-reorder.utils";
import { classifyPlaylistItem, type PlaylistItemVisibility } from "./playlist-visibility.utils";
import { requireOwnedPlaylist } from "./playlist.access";
import { toPlaylistItem } from "./playlist.mapper";

/** Page size when a client sends no `limit`. */
export const DEFAULT_ITEM_PAGE_LIMIT = 100;

/** Page bound for the system default list, which has no item cap: a client may page a long list in large pages. */
export const DEFAULT_LIST_ITEMS_MAX_LIMIT = PLAYLIST_REORDER_MAX_ITEMS;

/** The catalog filters of an items query; `watched` is rebound to the active profile, never to a query-string id. */
export function playlistItemFilters(profileId: string, query: PlaylistItemsQuery): PlaylistItemFilters {
	const filters: PlaylistItemFilters = {};
	if (query.q !== undefined) filters.q = query.q;
	if (query.type !== undefined) filters.type = query.type;
	if (query.libraryIds !== undefined) filters.libraryIds = parseCommaSeparated(query.libraryIds);
	if (query.genreIds !== undefined) filters.genreIds = parseCommaSeparated(query.genreIds);
	if (query.yearFrom !== undefined) filters.yearFrom = query.yearFrom;
	if (query.yearTo !== undefined) filters.yearTo = query.yearTo;
	if (query.watched !== undefined) filters.watched = { profileId, watched: coerceBoolean(query.watched) };

	return filters;
}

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
export async function requireAddableTitle(profileId: string, metadataId: string, tx?: DatabaseTransaction): Promise<PlaylistTitle> {
	const policy = await resolveProfilePolicy(profileId);
	const title = (await playlistTitlesReader.findByIds([metadataId], tx)).get(metadataId);
	if (title && classifyPlaylistItem(title, policy) !== "hidden") return title;

	throw new DomainError("not_found", "Title was not found", { code: "playlists.title_not_found", params: { metadataId } });
}

const ITEM_INCLUDES: ReadonlySet<string> = new Set(PLAYLIST_ITEM_INCLUDES);

/** The `include` names of an items request; an unknown name is refused rather than silently ignored. */
function parseItemIncludes(include: PlaylistItemsQuery["include"]): ReadonlySet<string> {
	const names = (Array.isArray(include) ? include : (include ?? "").split(","))
		.map((name) => name.trim())
		.filter((name) => name.length > 0);
	for (const name of names) {
		if (!ITEM_INCLUDES.has(name)) {
			throw new DomainError("validation", "Unknown include", { code: "validation.invalid_include", params: { include: name } });
		}
	}

	return new Set(names);
}

function cardsById<T extends { id?: string | undefined }>(cards: readonly T[]): Map<string, T> {
	return new Map(cards.flatMap((card) => (card.id === undefined ? [] : [[card.id, card] as const])));
}

/** The cards of the page's titles by id, in one catalog read; empty unless the request asked for `include=metadata`. */
async function loadItemCards(profileId: string, page: readonly PlaylistItemRow[], query: PlaylistItemsQuery) {
	const includes = parseItemIncludes(query.include);
	if (!includes.has("metadata") || page.length === 0) return new Map<string, NonNullable<PlaylistItem["metadata"]>>();

	const metadataIds = page.map((item) => item.metadataId);
	// The card is matched to its item by id, so a projection that leaves `id` out gets it added.
	const fields = query.fields === undefined || query.fields.split(",").includes("id") ? query.fields : `id,${query.fields}`;
	const cards = await metadataService.getAll({ metadataIds: metadataIds.join(","), fields, limit: metadataIds.length }, profileId);
	if (!includes.has("state")) return cardsById(cards.data);

	return cardsById((await withMetadataState(cards, profileId)).data);
}

/**
 * One page of a playlist's items in playlist order. `total` counts the visible items; `hiddenCount` counts the items
 * the profile's rating ceiling keeps out of the list. Only the checked entry points below call it, after resolving the
 * playlist under this profile.
 */
async function listPlaylistItemsForPlaylist(
	profileId: string,
	playlist: PlaylistRow,
	query: PlaylistItemsQuery,
): Promise<PlaylistItemsResponse> {
	const maxLimit = playlist.kind === "watchlist" ? DEFAULT_LIST_ITEMS_MAX_LIMIT : MAX_PLAYLIST_ITEMS;
	const pagination = resolvePageParams(query, { defaultLimit: DEFAULT_ITEM_PAGE_LIMIT, maxLimit });
	const contentRatingPolicy = await contentRatingPolicyForProfile(profileId);
	const page = await playlistItemsRepository.findVisiblePage(playlist.id, contentRatingPolicy, {
		offset: pagination.offset,
		limit: pagination.limit,
		filters: playlistItemFilters(profileId, query),
		sortBy: query.sortBy,
		sortOrder: query.sortOrder,
	});
	const cards = await loadItemCards(
		profileId,
		page.items.map((entry) => entry.item),
		query,
	);

	return {
		...createPageResponse({
			total: page.total,
			pagination,
			data: page.items.map((entry) => {
				const item = toPlaylistItem(entry.item, entry.playable ? "playable" : "unavailable");
				const card = cards.get(entry.item.metadataId);

				return card === undefined ? item : { ...item, metadata: card };
			}),
		}),
		hiddenCount: page.hiddenCount,
		counts: page.counts,
	};
}

/**
 * One page of a playlist's items in playlist order. `total` counts the visible items; `hiddenCount` counts the items
 * the profile's rating ceiling keeps out of the list.
 */
export async function listPlaylistItems(
	profileId: string | undefined,
	playlistId: string,
	query: PlaylistItemsQuery,
): Promise<PlaylistItemsResponse> {
	assertProfileId(profileId);
	const playlist = await requireOwnedPlaylist(profileId, playlistId);

	return await listPlaylistItemsForPlaylist(profileId, playlist, query);
}

/** One page of the active profile's default list; the default list is resolved under the profile, so it is owned. */
export async function listDefaultPlaylistItems(profileId: string | undefined, query: PlaylistItemsQuery): Promise<PlaylistItemsResponse> {
	assertProfileId(profileId);
	const playlist = await playlistsRepository.ensureDefaultForProfile(profileId);

	return await listPlaylistItemsForPlaylist(profileId, playlist, query);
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

	return await unitOfWorkRepository.run(
		async (tx) => {
			// The playlist must be owned before its title is checked, so a foreign playlist reports missing first.
			const playlist = await requireOwnedPlaylist(profileId, playlistId, tx);
			const title = await requireAddableTitle(profileId, body.metadataId, tx);
			const items = await playlistItemsRepository.listByPlaylist(playlist.id, tx);
			if (playlist.kind === "custom" && items.length >= MAX_PLAYLIST_ITEMS) {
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
		},
		{ immediate: true },
	);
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
