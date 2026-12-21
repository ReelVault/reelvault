import { expect, test } from "bun:test";

import { planVisibleReorder } from "./playlist-reorder.utils";

/** Positions 0, 2 and 3 are visible; position 1 belongs to a hidden item the client never sends. */
const VISIBLE = [
	{ id: "item-a", position: 0 },
	{ id: "item-b", position: 2 },
	{ id: "item-c", position: 3 },
];

test("visible items take the visible positions in the requested order and hidden positions stay put", () => {
	expect(planVisibleReorder(VISIBLE, ["item-c", "item-a", "item-b"])).toEqual([
		{ id: "item-c", position: 0 },
		{ id: "item-a", position: 2 },
		{ id: "item-b", position: 3 },
	]);
});

test("an order that leaves out a visible item is refused with a validation error", () => {
	expect(() => planVisibleReorder(VISIBLE, ["item-a", "item-b"])).toThrow(
		expect.objectContaining({ category: "validation", code: "playlists.reorder_mismatch" }),
	);
});

test("an order that names an item twice is refused with a validation error", () => {
	expect(() => planVisibleReorder(VISIBLE, ["item-a", "item-a", "item-b", "item-c"])).toThrow(
		expect.objectContaining({ category: "validation", code: "playlists.reorder_mismatch" }),
	);
});

test("an order that names an item the profile cannot see is refused with a validation error", () => {
	expect(() => planVisibleReorder(VISIBLE, ["item-a", "item-b", "item-hidden"])).toThrow(
		expect.objectContaining({ category: "validation", code: "playlists.reorder_mismatch" }),
	);
});
