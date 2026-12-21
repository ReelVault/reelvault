import { beforeEach, describe, expect, test } from "bun:test";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { clearCountCache } from "@/integrations/drizzle-orm/query/table-access/row-count.cache";

import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { episodesRepository } from "./episodes.repository";
import { genreRepository } from "./genres.repository";
import { moviesRepository } from "./movies.repository";
import { peopleRepository } from "./people.repository";
import { seasonsRepository } from "./seasons.repository";

const db = useTestDatabase();

/** Distinct, increasing timestamps so insertion order never matches every sort. */
function at(minutes: number): Date {
	return new Date(Date.UTC(2024, 0, 1, 0, minutes));
}

beforeEach(() => {
	// Counts are cached per table + filter signature and the suite shares one process.
	clearCountCache();
});

describe("people list sorts", () => {
	async function seedPeople(): Promise<void> {
		await db
			.client()
			.insert(schema.people)
			.values([
				{ id: "p-late", stableKey: "p-late", name: "Zed", createdAt: at(3), updatedAt: at(30) },
				{ id: "p-early", stableKey: "p-early", name: "Amy", createdAt: at(1), updatedAt: at(10) },
				{ id: "p-middle", stableKey: "p-middle", name: "Kim", createdAt: at(2), updatedAt: at(20) },
			]);
	}

	test("createdAt ascending returns the oldest person first with the full total", async () => {
		await seedPeople();

		const page = await peopleRepository.findPage({ sortBy: "createdAt", sortOrder: "asc", limit: 10, fields: "id" });

		expect(page.data.map((row) => row.id)).toEqual(["p-early", "p-middle", "p-late"]);
		expect(page.total).toBe(3);
	});

	test("updatedAt descending returns the most recently changed person first", async () => {
		await seedPeople();

		const page = await peopleRepository.findPage({ sortBy: "updatedAt", sortOrder: "desc", limit: 10, fields: "id" });

		expect(page.data.map((row) => row.id)).toEqual(["p-late", "p-middle", "p-early"]);
	});
});

describe("episode list sorts", () => {
	async function seedEpisodes(): Promise<void> {
		const client = db.client();
		await client
			.insert(schema.metadata)
			.values({ id: "show", stableKey: "show", title: "Show", type: "tv_show", releaseDate: "2024-01-01" });
		await client.insert(schema.seasons).values({ id: "season-1", stableKey: "season-1", metadataId: "show", seasonNumber: 1 });
		await client.insert(schema.episodes).values([
			{
				id: "e-charlie",
				stableKey: "e-charlie",
				seasonId: "season-1",
				episodeNumber: 3,
				title: "Charlie",
				airDate: "2024-03-03",
				createdAt: at(3),
				updatedAt: at(30),
			},
			{
				id: "e-alpha",
				stableKey: "e-alpha",
				seasonId: "season-1",
				episodeNumber: 1,
				title: "Alpha",
				airDate: "2024-01-01",
				createdAt: at(1),
				updatedAt: at(10),
			},
			{
				id: "e-bravo",
				stableKey: "e-bravo",
				seasonId: "season-1",
				episodeNumber: 2,
				title: "Bravo",
				airDate: "2024-02-02",
				createdAt: at(2),
				updatedAt: at(20),
			},
		]);
	}

	test("title ascending orders the page alphabetically", async () => {
		await seedEpisodes();

		const page = await episodesRepository.findPage({ sortBy: "title", sortOrder: "asc", limit: 10, fields: "id" });

		expect(page.data.map((row) => row.id)).toEqual(["e-alpha", "e-bravo", "e-charlie"]);
		expect(page.total).toBe(3);
	});

	test("airDate ascending orders the page by release date", async () => {
		await seedEpisodes();

		const page = await episodesRepository.findPage({ sortBy: "airDate", sortOrder: "asc", limit: 10, fields: "id" });

		expect(page.data.map((row) => row.id)).toEqual(["e-alpha", "e-bravo", "e-charlie"]);
	});

	test("createdAt ascending returns the oldest episode first", async () => {
		await seedEpisodes();

		const page = await episodesRepository.findPage({ sortBy: "createdAt", sortOrder: "asc", limit: 10, fields: "id" });

		expect(page.data.map((row) => row.id)).toEqual(["e-alpha", "e-bravo", "e-charlie"]);
	});

	test("updatedAt descending returns the most recently updated episode first", async () => {
		await seedEpisodes();

		const page = await episodesRepository.findPage({ sortBy: "updatedAt", sortOrder: "desc", limit: 10, fields: "id" });

		expect(page.data.map((row) => row.id)).toEqual(["e-charlie", "e-bravo", "e-alpha"]);
	});
});

describe("season list sorts", () => {
	async function seedSeasons(): Promise<void> {
		const client = db.client();
		await client
			.insert(schema.metadata)
			.values({ id: "show", stableKey: "show", title: "Show", type: "tv_show", releaseDate: "2024-01-01" });
		await client.insert(schema.seasons).values([
			{
				id: "s-winter",
				stableKey: "s-winter",
				metadataId: "show",
				seasonNumber: 3,
				name: "Winter",
				airDate: "2024-03-03",
				status: "ended",
				createdAt: at(3),
				updatedAt: at(30),
			},
			{
				id: "s-autumn",
				stableKey: "s-autumn",
				metadataId: "show",
				seasonNumber: 1,
				name: "Autumn",
				airDate: "2024-01-01",
				status: "returning",
				createdAt: at(1),
				updatedAt: at(10),
			},
			{
				id: "s-summer",
				stableKey: "s-summer",
				metadataId: "show",
				seasonNumber: 2,
				name: "Summer",
				airDate: "2024-02-02",
				status: "planned",
				createdAt: at(2),
				updatedAt: at(20),
			},
		]);
	}

	test("name ascending orders the page alphabetically", async () => {
		await seedSeasons();

		const page = await seasonsRepository.findPage({ sortBy: "name", sortOrder: "asc", limit: 10, fields: "id" });

		expect(page.data.map((row) => row.id)).toEqual(["s-autumn", "s-summer", "s-winter"]);
		expect(page.total).toBe(3);
	});

	test("airDate ascending orders the page by release date", async () => {
		await seedSeasons();

		const page = await seasonsRepository.findPage({ sortBy: "airDate", sortOrder: "asc", limit: 10, fields: "id" });

		expect(page.data.map((row) => row.id)).toEqual(["s-autumn", "s-summer", "s-winter"]);
	});

	test("status ascending orders the page by status text", async () => {
		await seedSeasons();

		const page = await seasonsRepository.findPage({ sortBy: "status", sortOrder: "asc", limit: 10, fields: "id" });

		expect(page.data.map((row) => row.id)).toEqual(["s-winter", "s-summer", "s-autumn"]);
	});

	test("createdAt ascending returns the oldest season first", async () => {
		await seedSeasons();

		const page = await seasonsRepository.findPage({ sortBy: "createdAt", sortOrder: "asc", limit: 10, fields: "id" });

		expect(page.data.map((row) => row.id)).toEqual(["s-autumn", "s-summer", "s-winter"]);
	});

	test("updatedAt descending returns the most recently updated season first", async () => {
		await seedSeasons();

		const page = await seasonsRepository.findPage({ sortBy: "updatedAt", sortOrder: "desc", limit: 10, fields: "id" });

		expect(page.data.map((row) => row.id)).toEqual(["s-winter", "s-summer", "s-autumn"]);
	});
});

describe("movie and named-entity list sorts", () => {
	test("movies updatedAt descending returns the most recently changed movie first", async () => {
		const client = db.client();
		await client.insert(schema.metadata).values([
			{ id: "m-late", stableKey: "m-late", title: "Late", type: "movie", releaseDate: "2024-01-01" },
			{ id: "m-early", stableKey: "m-early", title: "Early", type: "movie", releaseDate: "2024-01-01" },
			{ id: "m-middle", stableKey: "m-middle", title: "Middle", type: "movie", releaseDate: "2024-01-01" },
		]);
		await client.insert(schema.movies).values([
			{ id: "movie-late", stableKey: "movie-late", metadataId: "m-late", updatedAt: at(30) },
			{ id: "movie-early", stableKey: "movie-early", metadataId: "m-early", updatedAt: at(10) },
			{ id: "movie-middle", stableKey: "movie-middle", metadataId: "m-middle", updatedAt: at(20) },
		]);

		const page = await moviesRepository.findPage({ sortBy: "updatedAt", sortOrder: "desc", limit: 10, fields: "id" });

		expect(page.data.map((row) => row.id)).toEqual(["movie-late", "movie-middle", "movie-early"]);
		expect(page.total).toBe(3);
	});

	test("genres createdAt ascending returns the oldest genre first", async () => {
		await db
			.client()
			.insert(schema.genres)
			.values([
				{ id: "g-late", stableKey: "g-late", name: "Zed", createdAt: at(3), updatedAt: at(30) },
				{ id: "g-early", stableKey: "g-early", name: "Amy", createdAt: at(1), updatedAt: at(10) },
				{ id: "g-middle", stableKey: "g-middle", name: "Kim", createdAt: at(2), updatedAt: at(20) },
			]);

		const page = await genreRepository.findPage({ sortBy: "createdAt", sortOrder: "asc", limit: 10, fields: "id" });

		expect(page.data.map((row) => row.id)).toEqual(["g-early", "g-middle", "g-late"]);
		expect(page.total).toBe(3);
	});

	test("genres updatedAt descending returns the most recently changed genre first", async () => {
		await db
			.client()
			.insert(schema.genres)
			.values([
				{ id: "g-late", stableKey: "g-late", name: "Zed", createdAt: at(3), updatedAt: at(30) },
				{ id: "g-early", stableKey: "g-early", name: "Amy", createdAt: at(1), updatedAt: at(10) },
				{ id: "g-middle", stableKey: "g-middle", name: "Kim", createdAt: at(2), updatedAt: at(20) },
			]);

		const page = await genreRepository.findPage({ sortBy: "updatedAt", sortOrder: "desc", limit: 10, fields: "id" });

		expect(page.data.map((row) => row.id)).toEqual(["g-late", "g-middle", "g-early"]);
	});
});
