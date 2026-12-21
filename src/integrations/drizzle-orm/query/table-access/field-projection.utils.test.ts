import { beforeEach, describe, expect, test } from "bun:test";

import { eq, getTableColumns } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";

import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";
import { fieldsSegment, pickColumnsCached, selectManyWithFields } from "./field-projection.utils";
import { defineTableAccess } from "./table-access.factory";

const db = useTestDatabase();
const genres = defineTableAccess("genres", { primaryKeyColumn: "id" });

beforeEach(async () => {
	await db.client().insert(schema.genres).values({ id: "g1", stableKey: "s1", name: "Drama" });
});

describe("selectManyWithFields projection identity", () => {
	test("reordered, duplicated and spaced spellings return the same literal row", async () => {
		for (const fields of ["id,name", "name,id", "id,id,name", " id , name "]) {
			const rows = await selectManyWithFields(genres, {
				fields: parseFields({ fields }),
				required: ["id"],
				where: eq(schema.genres.id, "g1"),
				limit: 1,
			});

			expect(Object.keys(rows[0] ?? {}).toSorted()).toEqual(["id", "name"]);
			expect(rows[0]?.id).toBe("g1");
			expect(rows[0]?.name).toBe("Drama");
		}
	});

	test("a derived config appending id to a duplicated spelling returns the id column", async () => {
		const derived = { ...parseFields({ fields: "name,name" }), fields: ["name", "id"] };

		const rows = await selectManyWithFields(genres, {
			fields: derived,
			where: eq(schema.genres.id, "g1"),
			limit: 1,
		});

		expect(Object.keys(rows[0] ?? {}).toSorted()).toEqual(["id", "name"]);
		expect(rows[0]?.name).toBe("Drama");
	});

	test("an in-place push onto a handed-in fields array is reflected on the next read", async () => {
		const config = { fields: ["name"], relations: {} };

		const before = await selectManyWithFields(genres, {
			fields: config,
			where: eq(schema.genres.id, "g1"),
			limit: 1,
		});
		config.fields.push("id");
		const after = await selectManyWithFields(genres, {
			fields: config,
			where: eq(schema.genres.id, "g1"),
			limit: 1,
		});

		expect(Object.keys(before[0] ?? {}).toSorted()).toEqual(["name"]);
		expect(before[0]?.name).toBe("Drama");
		expect(Object.keys(after[0] ?? {}).toSorted()).toEqual(["id", "name"]);
		expect(after[0]?.id).toBe("g1");
		expect(after[0]?.name).toBe("Drama");
	});
});

describe("fieldsSegment", () => {
	test("returns the literal canonical segment for empty, single, reordered, duplicated, unicode and spaced spellings", () => {
		const cases: Array<readonly [string[], string]> = [
			[[], ""],
			[["id"], "id"],
			[["name", "id"], "id,name"],
			[["id", "name", "id", "name", "id"], "id,name"],
			[["éclair", "apple", "éclair", "🍿pop", "apple", "한국어", "zebra"], "apple,zebra,éclair,한국어,🍿pop"],
			[[" name", "name", " name", "name ", "name"], " name,name,name "],
			[["genres.name", "id", "genres.id", "cast.data.name", "genres.name"], "cast.data.name,genres.id,genres.name,id"],
		];

		for (const [fields, segment] of cases) {
			expect(fieldsSegment(fields)).toBe(segment);
		}
	});

	test("a pushed field is reflected in the segment on the next read", () => {
		const fields = ["name", "id"];

		expect(fieldsSegment(fields)).toBe("id,name");

		fields.push("stableKey", "name");

		expect(fieldsSegment(fields)).toBe("id,name,stableKey");
	});
});

describe("pickColumnsCached", () => {
	test("the same requested set returns the same selection object with the literal columns", () => {
		const columns = getTableColumns(schema.genres);
		const requested = new Set(["name", "id"]);

		const first = pickColumnsCached(columns, requested);
		const second = pickColumnsCached(columns, requested);

		expect(second).toBe(first);
		expect(Object.keys(first).toSorted()).toEqual(["id", "name"]);
	});

	test("an added column on the same requested set returns a selection with the new column", () => {
		const columns = getTableColumns(schema.genres);
		const requested = new Set(["name", "id"]);
		const first = pickColumnsCached(columns, requested);

		requested.add("stableKey");
		const next = pickColumnsCached(columns, requested);

		expect(Object.keys(first).toSorted()).toEqual(["id", "name"]);
		expect(Object.keys(next).toSorted()).toEqual(["id", "name", "stableKey"]);
	});

	test("a required column outside the requested set is picked", () => {
		const columns = getTableColumns(schema.genres);

		const selection = pickColumnsCached(columns, new Set(["name"]), ["id"]);

		expect(Object.keys(selection).toSorted()).toEqual(["id", "name"]);
	});
});
