import { describe, expect, test } from "bun:test";

import { asc, desc, eq } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";

import { insertPeople } from "../../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { decodeListCursor, encodeListCursor, listKeysetCondition } from "./list-keyset.utils";

const { client, sqlite } = useTestDatabase();

describe("list keyset cursor", () => {
	test("reads back the id it was made from", () => {
		expect(decodeListCursor(encodeListCursor("person-7"))).toBe("person-7");
	});

	test("reads a cursor issued with the current wire version", () => {
		// The version is part of the wire format: a bump rejects every cursor already handed out.
		const issued = Buffer.from(JSON.stringify({ v: 1, id: "person-7" })).toString("base64url");

		expect(decodeListCursor(issued)).toBe("person-7");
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
			// Ties on the sort value: the id breaks them inside the row value.
			{ id: "p-5", stableKey: "p-5", name: "Five", birthday: "1990-05-01" },
			{ id: "p-6", stableKey: "p-6", name: "Six", birthday: "2000-01-01" },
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
		["p-1", ["p-2", "p-3", "p-5", "p-4", "p-6"]],
		["p-2", ["p-3", "p-5", "p-4", "p-6"]],
		["p-3", ["p-5", "p-4", "p-6"]],
		["p-5", ["p-4", "p-6"]],
		["p-4", ["p-6"]],
		["p-6", []],
	])("ascending after %s", async (anchorId, expected) => {
		expect(await rowsAfter(anchorId, "asc")).toEqual(expected);
	});

	test.each([
		["p-6", ["p-4", "p-5", "p-3", "p-2", "p-1"]],
		["p-4", ["p-5", "p-3", "p-2", "p-1"]],
		["p-5", ["p-3", "p-2", "p-1"]],
		["p-3", ["p-2", "p-1"]],
		["p-2", ["p-1"]],
		["p-1", []],
	])("descending after %s", async (anchorId, expected) => {
		expect(await rowsAfter(anchorId, "desc")).toEqual(expected);
	});
});

describe("list keyset condition on a column that cannot hold nulls", () => {
	test.each(["asc", "desc"] as const)("%s pages seek the (sort, id) index instead of scanning it", (order) => {
		const condition = listKeysetCondition({
			column: schema.mediaFiles.createdAt,
			key: schema.mediaFiles.id,
			order,
			anchorId: "mf-anchor",
			anchorValue: 1_700_000_000,
		});
		const statement = client()
			.select({ id: schema.mediaFiles.id })
			.from(schema.mediaFiles)
			.where(condition)
			.orderBy(
				order === "asc" ? asc(schema.mediaFiles.createdAt) : desc(schema.mediaFiles.createdAt),
				order === "asc" ? asc(schema.mediaFiles.id) : desc(schema.mediaFiles.id),
			)
			.toSQL();
		const plan = sqlite()
			.query(`EXPLAIN QUERY PLAN ${statement.sql}`)
			.all(...(statement.params as never[]))
			.map((row) => (row as { detail: string }).detail)
			.join(" | ");

		expect(plan).toContain("SEARCH media_files USING COVERING INDEX media_files_created_at_id_idx");
	});
});
