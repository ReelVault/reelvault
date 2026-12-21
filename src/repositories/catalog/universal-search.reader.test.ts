import { describe, expect, test } from "bun:test";

import { SystemResourcesService } from "@/config/system-resources.service";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { MIB } from "@/utils/bytes/bytes.utils";

import { budgetsFromMemory } from "../../../tests/helpers/budgets.helper";
import {
	insertCompanies,
	insertGenres,
	insertKeywords,
	insertMetadata,
	insertMetadataCast,
	insertPeople,
} from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { clearUniversalSearchNamedCache, namedSourceCacheBudget, searchUniversal } from "./universal-search.reader";

const db = useTestDatabase();

async function seedMatrixCatalog() {
	await insertMetadata(db.client(), [
		{ stableKey: "movie:matrix", title: "Matrix", type: "movie", releaseDate: "1999-03-31", popularity: 5 },
		{ stableKey: "tv:matrix-show", title: "Matrix Show", type: "tv_show", releaseDate: "2001-01-01", popularity: 5 },
	]);
	await insertPeople(db.client(), [{ id: "person-1", stableKey: "person:matrix-director", name: "Matrix Director", popularity: 5 }]);
	await db.client().insert(schema.collections).values({ id: "collection-1", stableKey: "collection:matrix", name: "Matrix Collection" });
	await insertGenres(db.client(), [{ id: "genre-1", stableKey: "genre:matrix", name: "Matrix Genre" }]);
	await insertKeywords(db.client(), [{ id: "keyword-1", stableKey: "keyword:matrix", name: "Matrix Keyword" }]);
	await insertCompanies(db.client(), [{ id: "company-1", stableKey: "company:matrix", name: "Matrix Studios" }]);
}

describe("universal search hits", () => {
	test("returns one ranked page containing every supported entity kind but no episodes", async () => {
		await seedMatrixCatalog();

		const page = await searchUniversal({ q: "matrix", page: 1, limit: 50 });

		expect([...new Set(page.data.map((hit) => hit.type))].toSorted()).toEqual([
			"collection",
			"company",
			"genre",
			"keyword",
			"movie",
			"person",
			"tv_show",
		]);
		expect(page.total).toBe(7);
		expect(page.hasMore).toBe(false);
	});

	test("ranks exact titles, whole-word prefixes and prefixes before other text matches and other kinds", async () => {
		await insertMetadata(db.client(), [
			{ stableKey: "movie:dom", title: "Dom", type: "movie", releaseDate: "2001-01-01" },
			{ stableKey: "movie:house", title: "House", originalTitle: "Dom", type: "movie", releaseDate: "1982-01-01" },
			{ stableKey: "movie:dom-dobry", title: "Dom dobry", type: "movie", releaseDate: "2001-01-01" },
			{ stableKey: "movie:domino", title: "Domino", type: "movie", releaseDate: "2001-01-01" },
			{ stableKey: "movie:wielki-dom", title: "Wielki dom", type: "movie", releaseDate: "2001-01-01" },
		]);
		await insertGenres(db.client(), [{ id: "g1", stableKey: "genre:dom", name: "Dom Genre" }]);

		const page = await searchUniversal({ q: "dom", page: 1, limit: 20 });

		expect(page.data.map((hit) => hit.title)).toEqual(["Dom", "House", "Dom dobry", "Domino", "Wielki dom", "Dom Genre"]);
		expect(page.data[0]?.score).toBe(1);
	});

	test("keeps a title found only through its original title in the exact tier", async () => {
		await insertMetadata(db.client(), [
			{ stableKey: "movie:house", title: "House", originalTitle: "Dom", type: "movie", releaseDate: "1982-01-01" },
			{ stableKey: "movie:domino", title: "Domino", type: "movie", releaseDate: "2001-01-01" },
		]);

		const page = await searchUniversal({ q: "dom", page: 1, limit: 20 });

		expect(page.data.map((hit) => hit.title)).toEqual(["House", "Domino"]);
	});

	test("returns only the requested types", async () => {
		await seedMatrixCatalog();

		const page = await searchUniversal({ q: "matrix", types: ["genre", "company"], page: 1, limit: 50 });

		expect(page.data.map((hit) => hit.type)).toEqual(["genre", "company"]);
		expect(page.total).toBe(2);
	});

	test("carries a title's year and poster path and a person's first cast role", async () => {
		await insertMetadata(db.client(), [
			{ id: "matrix-id", stableKey: "movie:matrix", title: "Matrix", type: "movie", releaseDate: "1999-03-31" },
		]);
		await db.client().insert(schema.images).values({
			id: "image-poster",
			stableKey: "image:poster",
			localPath: "/images/poster.jpg",
			contentType: "image/jpeg",
		});
		await db.client().insert(schema.metadataImages).values({
			metadataId: "matrix-id",
			imageId: "image-poster",
			imageType: "poster",
		});
		await insertPeople(db.client(), [
			{ id: "person-1", stableKey: "person:director", name: "Matrix Director", imageId: "image-poster", popularity: 5 },
		]);
		await insertMetadataCast(db.client(), [
			{ metadataId: "matrix-id", personId: "person-1", role: "Director", character: null, sortOrder: 0 },
		]);

		const page = await searchUniversal({ q: "matrix", page: 1, limit: 20 });

		expect(page.data[0]).toMatchObject({
			type: "movie",
			title: "Matrix",
			subtitle: "1999",
			year: 1999,
			imagePath: "/v1/images/image-poster",
		});
		expect(page.data[1]).toMatchObject({
			type: "person",
			title: "Matrix Director",
			subtitle: "Director",
			imagePath: "/v1/images/image-poster",
		});
	});

	test("returns no hits when no source contains the term", async () => {
		await seedMatrixCatalog();

		const page = await searchUniversal({ q: "zzz-not-in-library", page: 1, limit: 20 });

		expect(page).toEqual({ data: [], page: 1, limit: 20, total: 0, totalPages: 0, hasMore: false });
	});
});

describe("universal search paging", () => {
	async function seedFiveGenres() {
		await insertGenres(
			db.client(),
			Array.from({ length: 5 }, (_, index) => ({
				id: `g${index + 1}`,
				stableKey: `genre:matrix-${index + 1}`,
				name: `Matrix ${index + 1}`,
			})),
		);
	}

	test("counts the union in SQL and returns the second page of a multi-page result", async () => {
		await seedFiveGenres();

		const page = await searchUniversal({ q: "matrix", page: 2, limit: 2 });

		expect(page.data.map((hit) => hit.title)).toEqual(["Matrix 3", "Matrix 4"]);
		expect(page).toMatchObject({ page: 2, limit: 2, total: 5, totalPages: 3, hasMore: true });
	});

	test("returns an empty last page with the same total and no next page", async () => {
		await seedFiveGenres();

		const page = await searchUniversal({ q: "matrix", page: 4, limit: 2 });

		expect(page).toMatchObject({ data: [], page: 4, limit: 2, total: 5, totalPages: 3, hasMore: false });
	});
});

describe("universal search named-branch cap", () => {
	async function seedNamedGenres(label: string, count: number) {
		const suffix = label.toLowerCase();
		await insertGenres(
			db.client(),
			Array.from({ length: count }, (_, index) => {
				const number = String(index + 1).padStart(3, "0");
				return { id: `g${number}`, stableKey: `genre:${suffix}-${number}`, name: `${label} ${number}` };
			}),
		);
	}

	test("returns every match when the named matches exactly fill the cache cap", async () => {
		await seedNamedGenres("Bounda", 512);

		const first = await searchUniversal({ q: "bounda", types: ["genre"], page: 1, limit: 3 });
		expect(first.data.map((hit) => hit.title)).toEqual(["Bounda 001", "Bounda 002", "Bounda 003"]);
		expect(first.total).toBe(512);
		expect(first.hasMore).toBe(true);

		const last = await searchUniversal({ q: "bounda", types: ["genre"], page: 171, limit: 3 });
		expect(last.data.map((hit) => hit.title)).toEqual(["Bounda 511", "Bounda 512"]);
		expect(last.total).toBe(512);
		expect(last.hasMore).toBe(false);
	});

	test("returns every match when the named matches exceed the cache cap by one", async () => {
		await seedNamedGenres("Boundb", 513);

		const first = await searchUniversal({ q: "boundb", types: ["genre"], page: 1, limit: 3 });
		expect(first.data.map((hit) => hit.title)).toEqual(["Boundb 001", "Boundb 002", "Boundb 003"]);
		expect(first.total).toBe(513);
		expect(first.hasMore).toBe(true);

		const last = await searchUniversal({ q: "boundb", types: ["genre"], page: 171, limit: 3 });
		expect(last.data.map((hit) => hit.title)).toEqual(["Boundb 511", "Boundb 512", "Boundb 513"]);
		expect(last.total).toBe(513);
		expect(last.hasMore).toBe(false);
	});
});

describe("universal search named cache", () => {
	test("sees a new named match after a catalog write clears the cached matches", async () => {
		await insertGenres(db.client(), [{ id: "genre-1", stableKey: "genre:matrix-a", name: "Matrix Genre" }]);

		const first = await searchUniversal({ q: "matrix", types: ["genre"], page: 1, limit: 20 });
		expect(first.total).toBe(1);
		expect(first.data.map((hit) => hit.title)).toEqual(["Matrix Genre"]);

		const repeated = await searchUniversal({ q: "matrix", types: ["genre"], page: 1, limit: 20 });
		expect(repeated.total).toBe(1);
		expect(repeated.data.map((hit) => hit.title)).toEqual(["Matrix Genre"]);

		await insertGenres(db.client(), [{ id: "genre-2", stableKey: "genre:matrix-b", name: "Matrix Genre 2" }]);
		clearUniversalSearchNamedCache();

		const refreshed = await searchUniversal({ q: "matrix", types: ["genre"], page: 1, limit: 20 });
		expect(refreshed.total).toBe(2);
		expect(refreshed.data.map((hit) => hit.title)).toEqual(["Matrix Genre", "Matrix Genre 2"]);
	});

	test("sizes the named-source byte budget from installed RAM", () => {
		expect(budgetsFromMemory(namedSourceCacheBudget, [1, 2, 32])).toEqual([4 * MIB, 8 * MIB, 8 * MIB]);
		expect(namedSourceCacheBudget(new SystemResourcesService({ totalMemoryKiB: () => undefined }))).toBe(4 * MIB);
	});
});

describe("universal search response parity", () => {
	async function seedParityCatalog() {
		await insertMetadata(db.client(), [
			{ id: "md-matrix", stableKey: "movie:matrix", title: "Matrix", type: "movie", releaseDate: "1999-03-31", popularity: 5 },
			{
				id: "md-matrix-show",
				stableKey: "tv:matrix-show",
				title: "Matrix Show",
				type: "tv_show",
				releaseDate: "2001-01-01",
				popularity: 5,
			},
			{ id: "md-star-wars", stableKey: "movie:star-wars", title: "Star Wars", type: "movie", releaseDate: "1977-05-25", popularity: 5 },
		]);
		await insertPeople(db.client(), [{ id: "person-1", stableKey: "person:matrix-director", name: "Matrix Director", popularity: 5 }]);
		await db.client().insert(schema.collections).values({ id: "collection-1", stableKey: "collection:matrix", name: "Matrix Collection" });
		await insertGenres(db.client(), [
			{ id: "genre-1", stableKey: "genre:matrix", name: "Matrix Genre" },
			{ id: "genre-2", stableKey: "genre:star", name: "Star Genre" },
		]);
		await insertKeywords(db.client(), [{ id: "keyword-1", stableKey: "keyword:matrix", name: "Matrix Keyword" }]);
		await insertCompanies(db.client(), [{ id: "company-1", stableKey: "company:matrix", name: "Matrix Studios" }]);
	}

	test.each([
		{
			label: "first page of a multi-page result",
			input: { q: "matrix", page: 1, limit: 3, types: undefined },
			expected: {
				data: [
					{ type: "movie", id: "md-matrix", title: "Matrix", subtitle: "1999", year: 1999, score: 1 },
					{ type: "tv_show", id: "md-matrix-show", title: "Matrix Show", subtitle: "2001", year: 2001, score: 0.9 },
					{ type: "person", id: "person-1", title: "Matrix Director", score: 0.9 },
				],
				page: 1,
				limit: 3,
				total: 7,
				totalPages: 3,
				hasMore: true,
			},
		},
		{
			label: "second page of a multi-page result",
			input: { q: "matrix", page: 2, limit: 3, types: undefined },
			expected: {
				data: [
					{ type: "collection", id: "collection-1", title: "Matrix Collection", score: 0.9 },
					{ type: "genre", id: "genre-1", title: "Matrix Genre", score: 0.9 },
					{ type: "keyword", id: "keyword-1", title: "Matrix Keyword", score: 0.9 },
				],
				page: 2,
				limit: 3,
				total: 7,
				totalPages: 3,
				hasMore: true,
			},
		},
		{
			label: "page past the end keeps the total",
			input: { q: "matrix", page: 4, limit: 3, types: undefined },
			expected: { data: [], page: 4, limit: 3, total: 7, totalPages: 3, hasMore: false },
		},
		{
			label: "type-filtered result",
			input: { q: "star", page: 1, limit: 10, types: ["genre", "movie"] as const },
			expected: {
				data: [
					{ type: "movie", id: "md-star-wars", title: "Star Wars", subtitle: "1977", year: 1977, score: 0.9 },
					{ type: "genre", id: "genre-2", title: "Star Genre", score: 0.9 },
				],
				page: 1,
				limit: 10,
				total: 2,
				totalPages: 1,
				hasMore: false,
			},
		},
		{
			label: "query with no hits",
			input: { q: "zzz", page: 1, limit: 10, types: undefined },
			expected: { data: [], page: 1, limit: 10, total: 0, totalPages: 0, hasMore: false },
		},
	])("returns the whole response for $label", async ({ input, expected }) => {
		await seedParityCatalog();

		const page = await searchUniversal({
			q: input.q,
			page: input.page,
			limit: input.limit,
			types: input.types ? [...input.types] : undefined,
		});

		expect(page).toEqual({ ...expected, data: [...expected.data] });
	});
});
