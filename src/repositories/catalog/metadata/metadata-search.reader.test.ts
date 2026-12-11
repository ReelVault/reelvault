import { describe, expect, test } from "bun:test";
import { insertGenres, insertMetadata } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { findTitlePrefixCandidates, searchGlobal } from "./metadata-search.reader";

const db = useTestDatabase();

function seedDomTitles() {
	return insertMetadata(db.client(), [
		{ stableKey: "movie:domino", title: "Domino", type: "movie", popularity: 5, releaseDate: "2001-01-01" },
		{ stableKey: "movie:dom-dobry", title: "Dom dobry", type: "movie", popularity: 5, releaseDate: "2001-01-01" },
		{ stableKey: "movie:dom-zyl", title: "Dom żył", type: "movie", popularity: 5, releaseDate: "2001-01-01" },
		{ stableKey: "movie:dom-warjatow", title: "Dom warjatów", type: "movie", popularity: 5, releaseDate: "2001-01-01" },
		{ stableKey: "movie:dom", title: "Dom", type: "movie", popularity: 5, releaseDate: "2001-01-01" },
		{ stableKey: "movie:wielki-dom", title: "Wielki dom", type: "movie", popularity: 5, releaseDate: "2001-01-01" },
	]);
}

describe("global search over genres", () => {
	test("lists a genre that starts with the term before one that only contains it", async () => {
		await insertGenres(db.client(), [
			{ id: "g1", stableKey: "genre:docudrama", name: "Docudrama" },
			{ id: "g2", stableKey: "genre:drama", name: "Drama" },
		]);

		const result = await searchGlobal({ term: "drama", limit: 10 });

		expect(result.genres.map((genre) => genre.name)).toEqual(["Drama", "Docudrama"]);
	});

	test.each(["%", "_"])("matches %p as a literal character, not as a wildcard", async (term) => {
		await insertGenres(db.client(), [
			{ id: "g1", stableKey: "genre:drama", name: "Drama" },
			{ id: "g2", stableKey: "genre:comedy", name: "Comedy" },
		]);

		const result = await searchGlobal({ term, limit: 10 });

		expect(result.genres).toEqual([]);
	});
});

describe("global search over titles", () => {
	test("lists the exact title, then titles starting with it, before longer words sharing the prefix", async () => {
		await seedDomTitles();

		const result = await searchGlobal({ term: "dom", limit: 10 });
		const titles = result.titles.map((title) => title.title);

		expect(titles[0]).toBe("Dom");
		expect(titles.slice(1, 4).toSorted()).toEqual(["Dom dobry", "Dom żył", "Dom warjatów"].toSorted());
		expect(titles.slice(4)).toEqual(["Domino", "Wielki dom"]);
	});

	test("returns the exact title even when only one result is requested", async () => {
		await seedDomTitles();

		const result = await searchGlobal({ term: "dom", limit: 1 });

		expect(result.titles.map((title) => title.title)).toEqual(["Dom"]);
	});

	test("keeps the exact title inside a pool crowded by single-word prefix matches", async () => {
		const dominos = Array.from({ length: 30 }, (_, index) => ({
			stableKey: `movie:domino${index + 1}`,
			title: `Domino${index + 1}`,
			type: "movie" as const,
			popularity: 5,
			releaseDate: "2001-01-01",
		}));
		await insertMetadata(db.client(), [
			...dominos,
			{ stableKey: "movie:dom", title: "Dom", type: "movie", popularity: 5, releaseDate: "2001-01-01" },
		]);

		const result = await searchGlobal({ term: "dom", limit: 5 });

		expect(result.titles[0]?.title).toBe("Dom");
		expect(result.titles).toHaveLength(5);
	});

	test("ranks a title by its original title without returning that field", async () => {
		await insertMetadata(db.client(), [
			{
				stableKey: "movie:house",
				title: "House",
				originalTitle: "Dom",
				type: "movie",
				popularity: 5,
				releaseDate: "2001-01-01",
			},
			{ stableKey: "movie:dom-dobry", title: "Dom dobry", type: "movie", popularity: 5, releaseDate: "2001-01-01" },
			{ stableKey: "movie:domino", title: "Domino", type: "movie", popularity: 5, releaseDate: "2001-01-01" },
		]);

		const result = await searchGlobal({ term: "dom", limit: 10 });

		expect(result.titles.map((title) => title.title)).toEqual(["House", "Dom dobry", "Domino"]);
		expect(result.titles[0]).not.toHaveProperty("originalTitle");
	});

	test("matches an exact title despite punctuation in the search term", async () => {
		await insertMetadata(db.client(), [
			{ stableKey: "movie:dom", title: "Dom", type: "movie", popularity: 5, releaseDate: "2001-01-01" },
			{ stableKey: "movie:domino", title: "Domino", type: "movie", popularity: 5, releaseDate: "2001-01-01" },
			{ stableKey: "movie:dom-dobry", title: "Dom dobry", type: "movie", popularity: 5, releaseDate: "2001-01-01" },
		]);

		const result = await searchGlobal({ term: "dom!", limit: 10 });

		expect(result.titles.map((title) => title.title)).toEqual(["Dom", "Dom dobry", "Domino"]);
	});

	test("returns no more titles than the limit when typo matches fill the gap after exact matches", async () => {
		await insertMetadata(db.client(), [
			{ stableKey: "movie:matrix", title: "Matrix", type: "movie", popularity: 5, releaseDate: "2001-01-01" },
			{ stableKey: "movie:matriz", title: "Matriz", type: "movie", popularity: 4, releaseDate: "2001-01-01" },
			{ stableKey: "movie:matrax", title: "Matrax", type: "movie", popularity: 3, releaseDate: "2001-01-01" },
			{ stableKey: "movie:matrice", title: "Matrice", type: "movie", popularity: 2, releaseDate: "2001-01-01" },
		]);

		const result = await searchGlobal({ term: "matrix", limit: 3 });

		expect(result.titles.map((title) => title.title)).toEqual(["Matrix", "Matriz", "Matrax"]);
	});
});

describe("title prefix candidates", () => {
	test("gathers every case variant once in title order", async () => {
		await insertMetadata(db.client(), [
			{ stableKey: "movie:star-alpha", title: "Star Alpha", type: "movie", releaseDate: "2001-01-01" },
			{ stableKey: "movie:star-bravo", title: "STAR Bravo", type: "movie", releaseDate: "2001-01-01" },
			{ stableKey: "movie:star-charlie", title: "star charlie", type: "movie", releaseDate: "2001-01-01" },
			{ stableKey: "movie:star-delta", title: "Star Delta", type: "movie", releaseDate: "2001-01-01" },
			{ stableKey: "movie:a-star", title: "A Star Is Born", type: "movie", releaseDate: "2001-01-01" },
		]);

		const candidates = await findTitlePrefixCandidates(db.client(), "star", 10);

		expect(candidates.map((row) => row.title)).toEqual(["STAR Bravo", "Star Alpha", "Star Delta", "star charlie"]);
	});
});

describe("global search response parity", () => {
	async function seedCaseVariantTitles() {
		await insertMetadata(db.client(), [
			{ id: "md-star-wars", stableKey: "movie:star-wars", title: "Star Wars", type: "movie", popularity: 9, releaseDate: "1977-05-25" },
			{
				id: "md-star-wars-ep",
				stableKey: "movie:star-wars-ep",
				title: "STAR WARS: Episode IV",
				type: "movie",
				popularity: 8,
				releaseDate: "1980-05-17",
			},
			{
				id: "md-star-wreck",
				stableKey: "movie:star-wreck",
				title: "star wreck chronicles",
				type: "movie",
				popularity: 7,
				releaseDate: "2009-01-01",
			},
			{ id: "md-star-trek", stableKey: "movie:star-trek", title: "StAr TrEk", type: "movie", popularity: 6, releaseDate: "2009-05-08" },
			{
				id: "md-the-star",
				stableKey: "movie:the-star",
				title: "The Star Wars Story",
				type: "movie",
				popularity: 5,
				releaseDate: "2016-01-01",
			},
		]);
	}

	const card = (id: string, title: string) => ({ id, title, type: "movie" as const, imageId: null, imageUpdatedAt: null });

	test.each([
		{
			term: "star w",
			titles: [
				card("md-star-wars", "Star Wars"),
				card("md-star-wreck", "star wreck chronicles"),
				card("md-star-wars-ep", "STAR WARS: Episode IV"),
				card("md-the-star", "The Star Wars Story"),
				card("md-star-trek", "StAr TrEk"),
			],
		},
		{
			term: "star",
			titles: [
				card("md-star-wars", "Star Wars"),
				card("md-star-trek", "StAr TrEk"),
				card("md-star-wreck", "star wreck chronicles"),
				card("md-star-wars-ep", "STAR WARS: Episode IV"),
				card("md-the-star", "The Star Wars Story"),
			],
		},
		{
			term: "sta",
			titles: [
				card("md-star-wars", "Star Wars"),
				card("md-star-trek", "StAr TrEk"),
				card("md-star-wreck", "star wreck chronicles"),
				card("md-star-wars-ep", "STAR WARS: Episode IV"),
				card("md-the-star", "The Star Wars Story"),
			],
		},
	])("keeps the ranked title cards for $term", async ({ term, titles }) => {
		await seedCaseVariantTitles();

		const result = await searchGlobal({ term, limit: 10 });

		expect(result).toEqual({ titles: [...titles], people: [], collections: [], genres: [] });
	});
});
