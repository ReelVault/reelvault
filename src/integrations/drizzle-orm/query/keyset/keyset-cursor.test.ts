import { describe, expect, test } from "bun:test";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import {
	decodeCursor,
	decodeCursorFor,
	decodeCursorForMode,
	decodeSortCursor,
	encodeCursor,
	encodeSortCursor,
	keysetRowValueWhere,
	type SortValueCursor,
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

const { client } = useTestDatabase();

function seededRandom(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state + 0x6d2b79f5) >>> 0;
		let value = Math.imul(state ^ (state >>> 15), 1 | state);
		value ^= value + Math.imul(value ^ (value >>> 7), 61 | value);

		return ((value ^ (value >>> 14)) >>> 0) / 4294967296;
	};
}

/** Independent (sortKey, id) ordering; titles and ids are ASCII, as in SQLite's BINARY collation. */
function sortedIds(rows: Array<{ id: string; title: string }>): string[] {
	return rows
		.toSorted((left, right) => {
			if (left.title !== right.title) return left.title < right.title ? -1 : 1;
			if (left.id !== right.id) return left.id < right.id ? -1 : 1;

			return 0;
		})
		.map((row) => row.id);
}

async function pageIds(pageSize: number): Promise<string[]> {
	const db = client();
	const seen: string[] = [];
	let cursor: SortValueCursor | undefined;

	for (let pageIndex = 0; pageIndex <= 7; pageIndex++) {
		const page = await db
			.select({ id: schema.metadata.id, title: schema.metadata.title })
			.from(schema.metadata)
			.where(cursor ? keysetRowValueWhere(schema.metadata.title, schema.metadata.id, cursor, "asc") : undefined)
			.orderBy(schema.metadata.title, schema.metadata.id)
			.limit(pageSize);
		if (page.length === 0) break;

		for (const row of page) seen.push(row.id);
		const last = page.at(-1);
		if (!last || page.length < pageSize) break;
		cursor = { sortValue: last.title, id: last.id };
	}

	return seen;
}

describe("keyset row-value pagination over tied sort keys", () => {
	test("pages tied titles in id order with no repeat or gap", async () => {
		const db = client();
		await db.insert(schema.metadata).values([
			{ id: "m-2", stableKey: "two", title: "b", type: "movie", releaseDate: "2001-01-02" },
			{ id: "m-1", stableKey: "one", title: "a", type: "movie", releaseDate: "2001-01-01" },
			{ id: "m-3", stableKey: "three", title: "b", type: "movie", releaseDate: "2001-01-03" },
		]);

		expect(await pageIds(2)).toEqual(["m-1", "m-2", "m-3"]);
	});

	test("visits every generated row exactly once for every page size", async () => {
		const db = client();
		const random = seededRandom(0x4b455953);
		const sortKeys = ["a", "b", "c"];

		for (let caseIndex = 0; caseIndex < 100; caseIndex++) {
			const rowCount = 1 + Math.floor(random() * 7);
			const pageSize = 1 + Math.floor(random() * 7);
			const rows = Array.from({ length: rowCount }, (_, index) => ({
				id: `m-${String(index).padStart(2, "0")}`,
				title: sortKeys[Math.floor(random() * sortKeys.length)] ?? "a",
			}));
			if (rows.length > 1) {
				const tied = rows[1];
				if (tied) tied.title = rows[0]?.title ?? "a";
			}

			await db.delete(schema.metadata);
			await db.insert(schema.metadata).values(
				rows.map((row, index) => ({
					id: row.id,
					stableKey: row.id,
					title: row.title,
					type: "movie" as const,
					releaseDate: `2001-02-${String(index + 1).padStart(2, "0")}`,
				})),
			);

			expect(await pageIds(pageSize)).toEqual(sortedIds(rows));
		}
	});
});
