import { describe, expect, test } from "bun:test";
import { insertGenres, insertMetadata } from "../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../tests/helpers/test-database.helper";
import { searchGlobal } from "./metadata-search.reader";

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
