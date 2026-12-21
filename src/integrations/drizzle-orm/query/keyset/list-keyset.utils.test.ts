import { describe, expect, test } from "bun:test";

import { asc, desc, eq } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";

import { insertPeople } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { decodeListCursor, encodeListCursor, listKeysetCondition } from "./list-keyset.utils";

const { client } = useTestDatabase();

describe("list keyset cursor", () => {
	test("reads back the id it was made from", () => {
		expect(decodeListCursor(encodeListCursor("person-7"))).toBe("person-7");
	});

	test("refuses text that is not a cursor", () => {
		expect(() => decodeListCursor("bm90LWEtY3Vyc29y")).toThrow(
			expect.objectContaining({ category: "validation", code: "validation.invalid_cursor" }),
		);
	});
});

describe("list keyset condition on a column that holds nulls", () => {
	async function rowsAfter(anchorId: string, order: "asc" | "desc"): Promise<string[]> {
		await insertPeople(client(), [
			{ id: "p-1", stableKey: "p-1", name: "One", birthday: null },
			{ id: "p-2", stableKey: "p-2", name: "Two", birthday: null },
			{ id: "p-3", stableKey: "p-3", name: "Three", birthday: "1990-05-01" },
			{ id: "p-4", stableKey: "p-4", name: "Four", birthday: "2000-01-01" },
		]);
		const anchor = (await client().select({ value: schema.people.birthday }).from(schema.people).where(eq(schema.people.id, anchorId)))[0];
		const rows = await client()
			.select({ id: schema.people.id })
			.from(schema.people)
			.where(
				listKeysetCondition({
					column: schema.people.birthday,
					key: schema.people.id,
					order,
					anchorId,
					anchorValue: anchor?.value,
				}),
			)
			.orderBy(
				order === "asc" ? asc(schema.people.birthday) : desc(schema.people.birthday),
				order === "asc" ? asc(schema.people.id) : desc(schema.people.id),
			);

		return rows.map((row) => row.id);
	}

	test.each([
		["p-1", ["p-2", "p-3", "p-4"]],
		["p-2", ["p-3", "p-4"]],
		["p-3", ["p-4"]],
		["p-4", []],
	])("ascending after %s", async (anchorId, expected) => {
		expect(await rowsAfter(anchorId, "asc")).toEqual(expected);
	});

	test.each([
		["p-4", ["p-3", "p-2", "p-1"]],
		["p-3", ["p-2", "p-1"]],
		["p-2", ["p-1"]],
		["p-1", []],
	])("descending after %s", async (anchorId, expected) => {
		expect(await rowsAfter(anchorId, "desc")).toEqual(expected);
	});
});
