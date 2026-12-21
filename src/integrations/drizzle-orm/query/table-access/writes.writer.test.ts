import { describe, expect, test } from "bun:test";

import { asc, eq } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { defineTableAccess } from "@/integrations/drizzle-orm/query/table-access/table-access.factory";
import { assertPresent } from "@/utils/errors/domain.errors";

import { useTestDatabase } from "../../../../../tests/helpers/test-database.helper";

const { client } = useTestDatabase();

const genres = defineTableAccess("genres", { primaryKeyColumn: "id" });

const genreId = (index: number) => `g${index}`;

const seedGenreRows = async (count: number) =>
	await client()
		.insert(schema.genres)
		.values(
			Array.from({ length: count }, (_, index) => ({
				id: genreId(index),
				stableKey: `s${index}`,
				name: `old-${index}`,
			})),
		);

const genreUpdates = (count: number) =>
	Array.from({ length: count }, (_, index) => ({ id: genreId(index), values: { name: `new-${index}` } }));

const createdAt = new Date(1_700_000_000_000);

describe("upsert", () => {
	test("does nothing for an empty value list", async () => {
		await expect(genres.upsert({ values: [], target: genres.table.id })).resolves.toEqual([]);
	});

	test("the inserted set updates the provided columns but keeps the original creation time", async () => {
		await client().insert(schema.genres).values({ id: "g1", stableKey: "s1", name: "Drama", createdAt, updatedAt: createdAt });

		await genres.upsert({ values: { id: "g1", stableKey: "s1", name: "Comedy" }, target: genres.table.id });

		const row = await genres.selectFirstById({ primaryId: "g1" });
		assertPresent(row, "genre");
		expect(row.name).toBe("Comedy");
		expect(row.createdAt.getTime()).toBe(createdAt.getTime());
	});

	test("an explicit set leaves columns it does not list unchanged", async () => {
		await client().insert(schema.genres).values({ id: "g1", stableKey: "s1", name: "Drama" });

		await genres.upsert({
			values: { id: "g1", stableKey: "s1", name: "Comedy" },
			target: genres.table.id,
			set: { name: "Thriller" },
		});

		const row = await genres.selectFirstById({ primaryId: "g1" });
		assertPresent(row, "genre");
		expect(row.name).toBe("Thriller");
		expect(row.stableKey).toBe("s1");
	});

	test("upserts a multi-row batch and returns every written row", async () => {
		await client()
			.insert(schema.genres)
			.values([
				{ id: "g1", stableKey: "s1", name: "Drama" },
				{ id: "g2", stableKey: "s2", name: "Comedy" },
			]);

		const rows = await genres.upsert({
			values: [
				{ id: "g1", stableKey: "s1", name: "Thriller" },
				{ id: "g2", stableKey: "s2", name: "Horror" },
			],
			target: genres.table.id,
			returning: true,
		});

		expect(rows.map((row) => row.name).toSorted()).toEqual(["Horror", "Thriller"]);
		const stored = await genres.selectMany({ orderBy: asc(genres.table.id) });
		expect(stored.map((row) => row.name)).toEqual(["Thriller", "Horror"]);
	});

	test("skips the update when setWhere is false and returns no row", async () => {
		await client().insert(schema.genres).values({ id: "g1", stableKey: "s1", name: "Drama" });

		const rows = await genres.upsert({
			values: { id: "g1", stableKey: "s1", name: "Comedy" },
			target: genres.table.id,
			set: { name: "Comedy" },
			setWhere: eq(genres.table.name, "Other"),
			returning: true,
		});

		expect(rows).toEqual([]);
		const stored = await genres.selectFirstById({ primaryId: "g1" });
		expect(stored?.name).toBe("Drama");
	});
});

describe("updateManyFields", () => {
	test("assigns each row its own value and skips rows without values", async () => {
		await client()
			.insert(schema.genres)
			.values([
				{ id: "g1", stableKey: "s1", name: "Drama" },
				{ id: "g2", stableKey: "s2", name: "Comedy" },
			]);

		await genres.updateManyFields({
			columns: { name: genres.table.name },
			updates: [
				{ id: "g1", values: { name: "Thriller" } },
				{ id: "g2", values: {} },
			],
		});

		const rows = await genres.selectMany({ orderBy: asc(genres.table.id) });
		expect(rows.map((row) => row.name)).toEqual(["Thriller", "Comedy"]);
	});

	test("updates every row in a 102-row update", async () => {
		await seedGenreRows(103);

		await genres.updateManyFields({ columns: { name: genres.table.name }, updates: genreUpdates(102) });

		expect((await genres.selectFirstById({ primaryId: "g99" }))?.name).toBe("new-99");
		expect((await genres.selectFirstById({ primaryId: "g100" }))?.name).toBe("new-100");
		expect((await genres.selectFirstById({ primaryId: "g101" }))?.name).toBe("new-101");
		expect((await genres.selectFirstById({ primaryId: "g102" }))?.name).toBe("old-102");
	});

	test("updates every row in a 2000-row update", async () => {
		await seedGenreRows(2000);

		await genres.updateManyFields({ columns: { name: genres.table.name }, updates: genreUpdates(2000) });

		expect((await genres.selectFirstById({ primaryId: "g0" }))?.name).toBe("new-0");
		expect((await genres.selectFirstById({ primaryId: "g99" }))?.name).toBe("new-99");
		expect((await genres.selectFirstById({ primaryId: "g100" }))?.name).toBe("new-100");
		expect((await genres.selectFirstById({ primaryId: "g1999" }))?.name).toBe("new-1999");
	});
});

describe("updateManyFields with repeated row ids", () => {
	test("keeps the first value for a repeated row id", async () => {
		await seedGenreRows(2);

		await genres.updateManyFields({
			columns: { name: genres.table.name },
			updates: [
				{ id: "g0", values: { name: "first" } },
				{ id: "g0", values: { name: "second" } },
				{ id: "g1", values: { name: "new-1" } },
			],
		});

		expect((await genres.selectFirstById({ primaryId: "g0" }))?.name).toBe("first");
		expect((await genres.selectFirstById({ primaryId: "g1" }))?.name).toBe("new-1");
	});

	test("merges disjoint fields for a repeated row id", async () => {
		await seedGenreRows(1);

		await genres.updateManyFields({
			columns: { name: genres.table.name, stableKey: genres.table.stableKey },
			updates: [
				{ id: "g0", values: { name: "first-name" } },
				{ id: "g0", values: { stableKey: "second-key" } },
			],
		});

		const row = await genres.selectFirstById({ primaryId: "g0" });
		expect(row?.name).toBe("first-name");
		expect(row?.stableKey).toBe("second-key");
	});

	test("keeps the first value for a repeated id past the first 100 updates", async () => {
		await seedGenreRows(102);
		const updates = genreUpdates(101);
		updates.push({ id: "g0", values: { name: "dup-late" } });

		await genres.updateManyFields({ columns: { name: genres.table.name }, updates });

		expect((await genres.selectFirstById({ primaryId: "g0" }))?.name).toBe("new-0");
		expect((await genres.selectFirstById({ primaryId: "g100" }))?.name).toBe("new-100");
	});

	test("lets a repeated id in a later 2000-row block overwrite the earlier value", async () => {
		await seedGenreRows(2000);
		const updates = genreUpdates(2000);
		updates.push({ id: "g0", values: { name: "dup-late" } });

		await genres.updateManyFields({ columns: { name: genres.table.name }, updates });

		expect((await genres.selectFirstById({ primaryId: "g0" }))?.name).toBe("dup-late");
		expect((await genres.selectFirstById({ primaryId: "g1999" }))?.name).toBe("new-1999");
	});
});

describe("updateManyFields in a caller's transaction", () => {
	test("applies a 102-row update committed by the caller's transaction", async () => {
		await seedGenreRows(102);

		await databaseFactory.transaction(async (tx) => {
			await genres.updateManyFields({ columns: { name: genres.table.name }, updates: genreUpdates(102), tx });
		});

		expect((await genres.selectFirstById({ primaryId: "g99" }))?.name).toBe("new-99");
		expect((await genres.selectFirstById({ primaryId: "g100" }))?.name).toBe("new-100");
		expect((await genres.selectFirstById({ primaryId: "g101" }))?.name).toBe("new-101");
	});

	test("rolls back a 102-row update when the caller's transaction fails", async () => {
		await seedGenreRows(102);
		const boom = new Error("boom");

		await expect(
			databaseFactory.transaction(async (tx) => {
				await genres.updateManyFields({ columns: { name: genres.table.name }, updates: genreUpdates(102), tx });
				throw boom;
			}),
		).rejects.toBe(boom);

		expect((await genres.selectFirstById({ primaryId: "g0" }))?.name).toBe("old-0");
		expect((await genres.selectFirstById({ primaryId: "g100" }))?.name).toBe("old-100");
	});
});

describe("update and delete by id list with a condition", () => {
	const seedGenres = async () =>
		await client()
			.insert(schema.genres)
			.values([
				{ id: "g1", stableKey: "s1", name: "Drama" },
				{ id: "g2", stableKey: "s2", name: "Noir" },
				{ id: "g3", stableKey: "s3", name: "Comedy" },
			]);
	const genreEntries = async () => (await genres.selectMany({ orderBy: asc(genres.table.id) })).map((row) => [row.id, row.name]);
	const genreIds = async () => (await genres.selectMany({ orderBy: asc(genres.table.id) })).map((row) => row.id);

	test("updates only the listed rows that also match the condition", async () => {
		await seedGenres();

		await genres.update({
			ids: ["g1", "g2"],
			where: eq(genres.table.name, "Drama"),
			values: { name: "Thriller" },
		});

		const rows = await genres.selectMany({ orderBy: asc(genres.table.id) });
		expect(rows.map((row) => [row.id, row.name])).toEqual([
			["g1", "Thriller"],
			["g2", "Noir"],
			["g3", "Comedy"],
		]);
	});

	test("deletes only the listed rows that also match the condition", async () => {
		await seedGenres();

		await genres.delete({ ids: ["g1", "g2"], where: eq(genres.table.name, "Drama") });

		const rows = await genres.selectMany({ orderBy: asc(genres.table.id) });
		expect(rows.map((row) => row.id)).toEqual(["g2", "g3"]);
	});

	test("applies an update to the where condition when the id list is empty", async () => {
		await seedGenres();

		await genres.update({ ids: [], where: eq(genres.table.name, "Drama"), values: { name: "Thriller" } });

		expect(await genreEntries()).toEqual([
			["g1", "Thriller"],
			["g2", "Noir"],
			["g3", "Comedy"],
		]);
	});

	test("deletes the rows matching the condition when the id list is empty", async () => {
		await seedGenres();

		await genres.delete({ ids: [], where: eq(genres.table.name, "Drama") });

		expect(await genreIds()).toEqual(["g2", "g3"]);
	});

	test("applies an update to the primary id when the id list is empty", async () => {
		await seedGenres();

		await genres.update({ ids: [], primaryId: "g2", values: { name: "Thriller" } });

		expect(await genreEntries()).toEqual([
			["g1", "Drama"],
			["g2", "Thriller"],
			["g3", "Comedy"],
		]);
	});

	test("deletes the primary id when the id list is empty", async () => {
		await seedGenres();

		await genres.delete({ ids: [], primaryId: "g2" });

		expect(await genreIds()).toEqual(["g1", "g3"]);
	});
});
