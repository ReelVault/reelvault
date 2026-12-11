import { DomainError } from "@/utils/errors/domain.errors";

export interface PlaylistItemSlot {
	id: string;
	position: number;
}

/**
 * Plans a reorder of the visible items. The client sends only the items it can see, in their new order. They take
 * the visible positions in ascending order, so every hidden item keeps its position. The request must name each
 * visible item exactly once; anything else is refused before a single row is written.
 */
export function planVisibleReorder(visible: readonly PlaylistItemSlot[], requestedIds: readonly string[]): PlaylistItemSlot[] {
	const visibleIds = new Set(visible.map((item) => item.id));
	const requested = new Set(requestedIds);
	const namesEveryVisibleItemOnce =
		requested.size === requestedIds.length && requested.size === visibleIds.size && requestedIds.every((id) => visibleIds.has(id));
	if (!namesEveryVisibleItemOnce) {
		throw new DomainError("validation", "The order must name every visible item exactly once", { code: "playlists.reorder_mismatch" });
	}

	const slots = visible.map((item) => item.position).toSorted((left, right) => left - right);

	return requestedIds.flatMap((id, index) => {
		const position = slots[index];

		return position === undefined ? [] : [{ id, position }];
	});
}
