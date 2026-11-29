import { describe, expect, test } from "bun:test";
import {
	decodeCursor,
	decodeCursorFor,
	decodeCursorForMode,
	decodeSortCursor,
	encodeCursor,
	encodeSortCursor,
} from "./keyset-cursor.utils";

const LEGACY_CREATED_AT = "eyJjcmVhdGVkQXQiOjE3MjUwMDAwMDAwMDAsImlkIjoibWV0YWRhdGEtNDIifQ";
const TITLE_ASC = "eyJ2IjoxLCJzb3J0IjoidGl0bGUiLCJvcmRlciI6ImFzYyIsInNvcnRWYWx1ZSI6IsSExYJhdHd5IiwiaWQiOiJtLTMifQ";
const SORT_TITLE_DESC = "eyJ2IjoxLCJzb3J0Ijoic29ydFRpdGxlIiwib3JkZXIiOiJkZXNjIiwic29ydFZhbHVlIjoiQWxwaGEiLCJpZCI6Im0tNyJ9";

const conflict = { category: "validation", code: "validation.pagination_mode_conflict" };

describe("KeysetCursor", () => {
	test("round-trips a createdAt and id cursor", () => {
		const cursor = { createdAt: 1_725_000_000_000, id: "metadata-42" };
		expect(decodeCursor(encodeCursor(cursor))).toEqual(cursor);
	});

	test("decodes an already issued base64url createdAt cursor", () => {
		expect(decodeCursor(LEGACY_CREATED_AT)).toEqual({ createdAt: 1_725_000_000_000, id: "metadata-42" });
	});

	test("encodes a versioned title cursor with the sort value and id", () => {
		expect(encodeSortCursor("title", "asc", { sortValue: "Ąłatwy", id: "m-3" })).toBe(TITLE_ASC);
		expect(encodeSortCursor("sortTitle", "desc", { sortValue: "Alpha", id: "m-7" })).toBe(SORT_TITLE_DESC);
	});

	test("decodes versioned cursors back to a sort value and id", () => {
		expect(decodeSortCursor(TITLE_ASC, "title", "asc")).toEqual({ sortValue: "Ąłatwy", id: "m-3" });
		expect(decodeSortCursor(SORT_TITLE_DESC, "sortTitle", "desc")).toEqual({ sortValue: "Alpha", id: "m-7" });
	});

	test("refuses a title cursor on the sortTitle sort", () => {
		expect(() => decodeSortCursor(TITLE_ASC, "sortTitle", "asc")).toThrow(expect.objectContaining(conflict));
	});

	test("refuses a cursor on the opposite sort order", () => {
		expect(() => decodeSortCursor(TITLE_ASC, "title", "desc")).toThrow(expect.objectContaining(conflict));
	});

	test("refuses a createdAt cursor on a title sort", () => {
		expect(() => decodeSortCursor(LEGACY_CREATED_AT, "title", "asc")).toThrow(expect.objectContaining(conflict));
	});

	test("refuses a title cursor where only createdAt cursors are accepted", () => {
		expect(() => decodeCursor(TITLE_ASC)).toThrow(expect.objectContaining(conflict));
	});

	test("rejects malformed cursors", () => {
		expect(() => decodeCursor("not-a-cursor")).toThrow(
			expect.objectContaining({ category: "validation", code: "validation.invalid_cursor" }),
		);
	});
});

describe("decodeCursorFor", () => {
	test("decodes a cursor in cursor mode", () => {
		const cursor = { createdAt: 1, id: "m-1" };
		expect(decodeCursorFor(encodeCursor(cursor), true, "cursor requires desc")).toEqual(cursor);
	});

	test("rejects a cursor outside cursor mode", () => {
		expect(() => decodeCursorFor("not-a-cursor", false, "cursor requires desc")).toThrow(
			expect.objectContaining({ category: "validation", code: "validation.cursor_not_supported" }),
		);
	});

	test("returns undefined when no cursor is supplied", () => {
		expect(decodeCursorFor(undefined, true, "cursor requires desc")).toBeUndefined();
		expect(decodeCursorFor(undefined, false, "cursor requires desc")).toBeUndefined();
	});
});

describe("decodeCursorForMode", () => {
	test("decodes a title cursor for the matching mode", () => {
		expect(decodeCursorForMode(TITLE_ASC, true, { sort: "title", order: "asc" }, "cursor requires title")).toEqual({
			sortValue: "Ąłatwy",
			id: "m-3",
		});
	});

	test("rejects a title cursor used with another sorting", () => {
		expect(() => decodeCursorForMode(TITLE_ASC, true, { sort: "sortTitle", order: "asc" }, "cursor requires title")).toThrow(
			expect.objectContaining(conflict),
		);
	});

	test("rejects a cursor on a sort that cannot seek", () => {
		expect(() => decodeCursorForMode(TITLE_ASC, false, { sort: "createdAt", order: "desc" }, "cursor requires keyset sorting")).toThrow(
			expect.objectContaining({ category: "validation", code: "validation.cursor_not_supported" }),
		);
	});
});
