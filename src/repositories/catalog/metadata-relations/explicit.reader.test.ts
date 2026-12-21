import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DatabaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { loadJunctionRows, loadRelationRows, shouldLoadRelation } from "./explicit.reader";

const ALL_RELATIONS = "collections,companies,genres,keywords,cast,crew,images,rating,providers,lockedFields";

let tempDir: string;
let factory: DatabaseFactory;

beforeEach(() => {
	tempDir = mkdtempSync(join(tmpdir(), "rv-explicit-relations-"));
	factory = new DatabaseFactory(join(tempDir, "test.sqlite"));
	factory.migrate();
});

afterEach(() => {
	factory.shutdown();
	removeTreeSync(tempDir);
});

/** One title carrying one row in each relation family, plus a bare title with none. */
async function seedTitles(): Promise<void> {
	const db = factory.getClient();

	await db.insert(schema.metadata).values([
		{ id: "meta-related", stableKey: "explicit-related", title: "Related", type: "movie", releaseDate: "2001-01-01" },
		{ id: "meta-bare", stableKey: "explicit-bare", title: "Bare", type: "movie", releaseDate: "2002-01-01" },
	]);
	await db.insert(schema.genres).values({ id: "genre-drama", stableKey: "genre-drama", name: "Drama" });
	await db.insert(schema.metadataGenres).values({ metadataId: "meta-related", genreId: "genre-drama" });
	await db.insert(schema.collections).values({ id: "collection-saga", stableKey: "collection-saga", name: "Saga" });
	await db.insert(schema.metadataCollections).values({ metadataId: "meta-related", collectionId: "collection-saga", sortOrder: 1 });
	await db.insert(schema.people).values([
		{ id: "person-lead", stableKey: "person-lead", name: "Lead Actor" },
		{ id: "person-director", stableKey: "person-director", name: "Director" },
	]);
	await db
		.insert(schema.metadataCast)
		.values({ metadataId: "meta-related", personId: "person-lead", role: "Lead", character: "Hero", sortOrder: 1 });
	await db
		.insert(schema.metadataCrew)
		.values({ metadataId: "meta-related", personId: "person-director", job: "Director", department: "Directing" });
	await db.insert(schema.images).values({
		id: "image-poster",
		stableKey: "image-poster",
		localPath: "/images/poster.webp",
		contentType: "image/webp",
		width: 300,
		height: 450,
		fileSize: 1000,
		optimizationVersion: 1,
	});
	await db.insert(schema.metadataImages).values({ metadataId: "meta-related", imageId: "image-poster", imageType: "poster" });
	await db.insert(schema.metadataRatings).values({
		metadataId: "meta-related",
		source: "tmdb",
		label: "TMDB",
		value: 7,
		votes: 100,
		maxValue: 10,
		url: "https://example.test/tmdb",
	});
	await db.insert(schema.metadataLockedFields).values({ metadataId: "meta-related", field: "title" });
}

describe("explicit relation rows", () => {
	test("junction rows return the seeded collections and genres with every entity column", async () => {
		await seedTitles();
		const fields = parseFields({ fields: ALL_RELATIONS });
		const client = factory.getClient();

		const [collections, , genres] = await loadJunctionRows(client, ["meta-related", "meta-bare"], fields, (rel) =>
			shouldLoadRelation(fields, rel, false),
		);

		expect(collections).toEqual([{ metadataId: "meta-related", data: expect.objectContaining({ id: "collection-saga", name: "Saga" }) }]);
		expect(genres).toHaveLength(1);
		expect(genres[0]?.metadataId).toBe("meta-related");
		expect(genres[0]?.data).toMatchObject({ id: "genre-drama", stableKey: "genre-drama", name: "Drama" });
		expect(Object.keys(genres[0]?.data ?? {}).toSorted()).toEqual(["createdAt", "id", "name", "stableKey", "updatedAt"]);
	});

	test("relation rows return the seeded cast, crew, image, rating and locked field", async () => {
		await seedTitles();
		const fields = parseFields({ fields: ALL_RELATIONS });
		const client = factory.getClient();

		const [cast, crew, images, rating, lockedFields] = await loadRelationRows(client, ["meta-related", "meta-bare"], fields, (rel) =>
			shouldLoadRelation(fields, rel, false),
		);

		expect(cast).toHaveLength(1);
		expect(cast[0]).toMatchObject({
			metadataId: "meta-related",
			role: "Lead",
			character: "Hero",
			sortOrder: 1,
			data: { id: "person-lead", name: "Lead Actor" },
		});
		expect(crew).toHaveLength(1);
		expect(crew[0]).toMatchObject({
			metadataId: "meta-related",
			job: "Director",
			department: "Directing",
			data: { id: "person-director", name: "Director" },
		});
		expect(images).toHaveLength(1);
		expect(images[0]).toMatchObject({
			metadataId: "meta-related",
			imageType: "poster",
			data: { id: "image-poster", localPath: "/images/poster.webp", width: 300, height: 450 },
		});
		expect(rating).toHaveLength(1);
		expect(rating[0]?.data).toMatchObject({ source: "tmdb", label: "TMDB", value: 7, votes: 100, maxValue: 10 });
		expect(lockedFields).toEqual([{ metadataId: "meta-related", field: "title" }]);
	});

	test("explicit rows are empty for an empty id list", async () => {
		await seedTitles();
		const fields = parseFields({ fields: ALL_RELATIONS });
		const client = factory.getClient();
		const includes = (rel: string) => shouldLoadRelation(fields, rel, false);

		expect(await loadJunctionRows(client, [], fields, includes)).toEqual([[], [], [], [], []]);
		expect(await loadRelationRows(client, [], fields, includes)).toEqual([[], [], [], [], []]);
	});

	test("duplicate ids do not duplicate the seeded genre row", async () => {
		await seedTitles();
		const fields = parseFields({ fields: ALL_RELATIONS });
		const client = factory.getClient();

		const [, , genres] = await loadJunctionRows(client, ["meta-related", "meta-related", "meta-bare"], fields, (rel) =>
			shouldLoadRelation(fields, rel, false),
		);

		expect(genres).toHaveLength(1);
		expect(genres[0]?.data).toMatchObject({ id: "genre-drama", name: "Drama" });
	});

	test("a single-id call and a page call return the same seeded genre columns", async () => {
		await seedTitles();
		const fields = parseFields({ fields: ALL_RELATIONS });
		const client = factory.getClient();
		const includes = (rel: string) => shouldLoadRelation(fields, rel, false);

		const [, , single] = await loadJunctionRows(client, ["meta-related"], fields, includes);
		const [, , page] = await loadJunctionRows(client, ["meta-bare", "meta-related", "meta-missing"], fields, includes);

		for (const genres of [single, page]) {
			expect(genres).toHaveLength(1);
			expect(genres[0]?.metadataId).toBe("meta-related");
			expect(Object.keys(genres[0]?.data ?? {}).toSorted()).toEqual(["createdAt", "id", "name", "stableKey", "updatedAt"]);
			expect(genres[0]?.data).toMatchObject({ id: "genre-drama", stableKey: "genre-drama", name: "Drama" });
		}
	});

	test("a narrower projection returns no entity columns where the full projection returns every column", async () => {
		await seedTitles();
		const client = factory.getClient();
		const narrow = parseFields({ fields: "id" });
		const full = parseFields({ fields: ALL_RELATIONS });

		const [, , narrowed] = await loadJunctionRows(client, ["meta-related"], narrow, () => true);
		const [, , complete] = await loadJunctionRows(client, ["meta-related"], full, () => true);

		expect(narrowed).toHaveLength(1);
		expect(Object.keys(narrowed[0]?.data ?? {})).toEqual([]);
		expect(complete).toHaveLength(1);
		expect(Object.keys(complete[0]?.data ?? {}).toSorted()).toEqual(["createdAt", "id", "name", "stableKey", "updatedAt"]);
	});
});

describe("explicit relation rows on repeat calls", () => {
	test("a repeated nested genre projection returns every genre column", async () => {
		await seedTitles();
		const client = factory.getClient();

		for (let attempt = 0; attempt < 2; attempt++) {
			const fields = parseFields({ fields: "id,genres.name" });
			const [, , genres] = await loadJunctionRows(client, ["meta-related"], fields, (rel) => shouldLoadRelation(fields, rel, false));

			expect(genres).toHaveLength(1);
			expect(genres[0]?.metadataId).toBe("meta-related");
			expect(genres[0]?.data.id).toBe("genre-drama");
			expect(genres[0]?.data.name).toBe("Drama");
			expect(Object.keys(genres[0]?.data ?? {}).toSorted()).toEqual(["createdAt", "id", "name", "stableKey", "updatedAt"]);
		}
	});

	test("a repeated nested projection returns every cast and rating column", async () => {
		await seedTitles();
		const client = factory.getClient();

		for (let attempt = 0; attempt < 2; attempt++) {
			const fields = parseFields({ fields: "id,cast.role,cast.data.name,rating.scores.value" });
			const [cast, , , rating] = await loadRelationRows(client, ["meta-related"], fields, (rel) => shouldLoadRelation(fields, rel, false));

			expect(cast).toHaveLength(1);
			expect(Object.keys(cast[0] ?? {}).toSorted()).toEqual(["character", "data", "metadataId", "role", "sortOrder"]);
			expect(cast[0]?.role).toBe("Lead");
			expect(cast[0]?.data.name).toBe("Lead Actor");
			expect(Object.keys(cast[0]?.data ?? {}).toSorted()).toEqual([
				"biography",
				"birthday",
				"createdAt",
				"gender",
				"id",
				"imageId",
				"knownCredits",
				"name",
				"popularity",
				"providerExternalId",
				"providerName",
				"stableKey",
				"updatedAt",
			]);
			expect(rating).toHaveLength(1);
			expect(rating[0]?.data.value).toBe(7);
			expect(Object.keys(rating[0]?.data ?? {}).toSorted()).toEqual(["label", "maxValue", "metadataId", "source", "url", "value", "votes"]);
		}
	});

	test("the same fields narrowed to a different image kind keep only that kind", async () => {
		await seedTitles();
		const client = factory.getClient();
		const base = parseFields({ fields: "images" });

		const [, , posterImages] = await loadRelationRows(client, ["meta-related"], { ...base, imageTypes: ["poster"] }, () => true);
		const [, , backdropImages] = await loadRelationRows(client, ["meta-related"], { ...base, imageTypes: ["backdrop"] }, () => true);

		expect(posterImages).toHaveLength(1);
		expect(posterImages[0]?.imageType).toBe("poster");
		expect(backdropImages).toEqual([]);
	});
});

describe("explicit relation rows across derived fields configs", () => {
	test("a derived config appending id keeps the seeded genre columns", async () => {
		await seedTitles();
		const client = factory.getClient();
		const parsed = parseFields({ fields: "title,genres.name" });
		const cursor = { ...parsed, fields: [...parsed.fields, "id"] };
		const offset = {
			fields: [...parsed.fields, "id"],
			relations: parsed.relations,
			imageTypes: parsed.imageTypes,
			__original: parsed.__original,
		};
		const reordered = { fields: ["id", "genres.name", "genres.name", "title"], relations: {} };

		for (const fields of [cursor, offset, reordered]) {
			const [, , genres] = await loadJunctionRows(client, ["meta-related"], fields, (rel) => shouldLoadRelation(fields, rel, false));

			expect(genres).toHaveLength(1);
			expect(genres[0]?.metadataId).toBe("meta-related");
			expect(genres[0]?.data.name).toBe("Drama");
			expect(Object.keys(genres[0]?.data ?? {}).toSorted()).toEqual(["createdAt", "id", "name", "stableKey", "updatedAt"]);
		}
	});

	test("a derived config adding a nested relation beyond its stale original returns the seeded genre columns", async () => {
		await seedTitles();
		const client = factory.getClient();
		const parsed = parseFields({ fields: "id,title" });
		const { _mask: _droppedMask, _fieldSet: _droppedFieldSet, ...base } = parsed;
		const derived = { ...base, fields: [...base.fields, "genres.name", "genres.name"] };

		const [, , genres] = await loadJunctionRows(client, ["meta-related"], derived, (rel) => shouldLoadRelation(derived, rel, false));

		expect(genres).toHaveLength(1);
		expect(genres[0]?.metadataId).toBe("meta-related");
		expect(genres[0]?.data.name).toBe("Drama");
		expect(Object.keys(genres[0]?.data ?? {}).toSorted()).toEqual(["createdAt", "id", "name", "stableKey", "updatedAt"]);
	});

	test("an empty fields config returns every seeded genre column", async () => {
		await seedTitles();
		const client = factory.getClient();
		const fields = parseFields({});

		const [, , genres] = await loadJunctionRows(client, ["meta-related"], fields, () => true);

		expect(genres).toHaveLength(1);
		expect(genres[0]?.metadataId).toBe("meta-related");
		expect(genres[0]?.data.name).toBe("Drama");
		expect(Object.keys(genres[0]?.data ?? {}).toSorted()).toEqual(["createdAt", "id", "name", "stableKey", "updatedAt"]);
	});
});
