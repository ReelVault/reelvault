import { beforeEach, describe, expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { clearCountCache } from "@/integrations/drizzle-orm/query/table-access/row-count.cache";

import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { metadataRepository } from "./metadata.repository";

const db = useTestDatabase();

beforeEach(() => {
	clearCountCache();
});

interface SeedRow {
	id: string;
	title: string;
	releaseDate: string;
	originCountry: string;
	status: string;
	hasPoster: boolean;
	addedSeconds?: number;
	originalTitle?: string;
	ratingValue?: number;
	runtimeSeconds?: number;
	castOrder: number;
}

const TITLES: SeedRow[] = [
	{
		id: "m-1990",
		title: "Alpha Ninety",
		releaseDate: "1990-05-01",
		originCountry: "US",
		status: "released",
		hasPoster: true,
		addedSeconds: 1_000,
		ratingValue: 8,
		runtimeSeconds: 5_400,
		castOrder: 2,
	},
	{
		id: "m-1999",
		title: "Beta Nine",
		releaseDate: "1999-12-31",
		originCountry: "FR",
		status: "released",
		hasPoster: false,
		addedSeconds: 2_000,
		ratingValue: 6,
		runtimeSeconds: 7_200,
		castOrder: 9_999,
	},
	{
		id: "m-2000",
		title: "Gamma Zero",
		releaseDate: "2000-01-01",
		originCountry: "US",
		status: "upcoming",
		hasPoster: false,
		castOrder: 9_999,
	},
	{
		id: "m-2020",
		title: "Delta Twenty",
		originalTitle: "Delta Original",
		releaseDate: "2020-06-15",
		originCountry: "JP",
		status: "released",
		hasPoster: true,
		addedSeconds: 3_000,
		ratingValue: 9,
		runtimeSeconds: 10_800,
		castOrder: 0,
	},
];

async function seedCatalog(): Promise<void> {
	const client = db.client();
	await client.insert(schema.metadata).values(
		TITLES.map((title) => ({
			id: title.id,
			stableKey: title.id,
			title: title.title,
			originalTitle: title.originalTitle,
			type: "movie" as const,
			releaseDate: title.releaseDate,
			originCountry: title.originCountry,
			status: title.status,
			hasPoster: title.hasPoster,
			ratingValue: title.ratingValue,
			runtimeSeconds: title.runtimeSeconds,
			castOrder: title.castOrder,
			latestMediaCreatedAt: title.addedSeconds ? new Date(title.addedSeconds * 1_000) : null,
		})),
	);
	await client.insert(schema.libraries).values({ id: "lib-1", name: "Library", type: "movies" });
	await client
		.insert(schema.movies)
		.values(TITLES.map((title) => ({ id: `movie-${title.id}`, stableKey: `movie-${title.id}`, metadataId: title.id })));
	await client.insert(schema.mediaFiles).values([
		{
			id: "f-1990",
			libraryId: "lib-1",
			metadataId: "m-1990",
			movieId: "movie-m-1990",
			fileName: "f-1990.mkv",
			filePath: "/media/f-1990.mkv",
			duration: 5_400,
			createdAt: new Date(1_000 * 1_000),
		},
		{
			id: "f-1999",
			libraryId: "lib-1",
			metadataId: "m-1999",
			movieId: "movie-m-1999",
			fileName: "f-1999.mkv",
			filePath: "/media/f-1999.mkv",
			duration: 7_200,
			createdAt: new Date(2_000 * 1_000),
		},
		{
			id: "f-2020-short",
			libraryId: "lib-1",
			metadataId: "m-2020",
			movieId: "movie-m-2020",
			fileName: "f-2020-short.mkv",
			filePath: "/media/f-2020-short.mkv",
			duration: 3_600,
			createdAt: new Date(3_000 * 1_000),
		},
		{
			id: "f-2020-long",
			libraryId: "lib-1",
			metadataId: "m-2020",
			movieId: "movie-m-2020",
			fileName: "f-2020-long.mkv",
			filePath: "/media/f-2020-long.mkv",
			duration: 10_800,
			createdAt: new Date(3_000 * 1_000),
		},
	]);
	await client.insert(schema.people).values([
		{ id: "p-1990-a", stableKey: "p-1990-a", name: "First Billed" },
		{ id: "p-1990-b", stableKey: "p-1990-b", name: "Second Billed" },
		{ id: "p-1999", stableKey: "p-1999", name: "Unranked" },
		{ id: "p-2020", stableKey: "p-2020", name: "Lead" },
	]);
	await client.insert(schema.metadataCast).values([
		{ metadataId: "m-1990", personId: "p-1990-a", role: "Actor", sortOrder: 2 },
		{ metadataId: "m-1990", personId: "p-1990-b", role: "Actor", sortOrder: 5 },
		{ metadataId: "m-1999", personId: "p-1999", role: "Actor", sortOrder: -1 },
		{ metadataId: "m-2020", personId: "p-2020", role: "Actor", sortOrder: 0 },
	]);
	await client.insert(schema.genres).values([
		{ id: "g-action", stableKey: "g-action", name: "Action" },
		{ id: "g-drama", stableKey: "g-drama", name: "Drama" },
		{ id: "g-comedy", stableKey: "g-comedy", name: "Comedy" },
	]);
	await client.insert(schema.metadataGenres).values([
		{ metadataId: "m-1990", genreId: "g-action" },
		{ metadataId: "m-1990", genreId: "g-drama" },
		{ metadataId: "m-1999", genreId: "g-action" },
		{ metadataId: "m-2020", genreId: "g-drama" },
		{ metadataId: "m-2020", genreId: "g-comedy" },
	]);
	await client.insert(schema.metadataRatings).values([
		{ metadataId: "m-1990", source: "tmdb", value: 8, votes: 100, maxValue: 10 },
		{ metadataId: "m-1990", source: "imdb", value: 70, votes: 50, maxValue: 100 },
		{ metadataId: "m-1999", source: "tmdb", value: 6, votes: 10, maxValue: 10 },
		{ metadataId: "m-2020", source: "tmdb", value: 9, votes: 5, maxValue: 10 },
	]);
	await client.insert(schema.users).values([
		{ id: "user-1", name: "One", email: "one@example.test", emailVerified: true },
		{ id: "user-2", name: "Two", email: "two@example.test", emailVerified: true },
	]);
	await client.insert(schema.profiles).values([
		{ id: "p1", userId: "user-1", name: "Viewer One" },
		{ id: "p2", userId: "user-2", name: "Viewer Two" },
	]);
	await client.insert(schema.playlists).values([
		{ id: "list-p1", profileId: "p1", kind: "watchlist", name: null, description: null, autoRemoveWatched: true },
		{ id: "list-p2", profileId: "p2", kind: "watchlist", name: null, description: null, autoRemoveWatched: true },
	]);
	await client.insert(schema.playlistItems).values([
		{ id: "i1", playlistId: "list-p1", metadataId: "m-1990", position: 0 },
		{ id: "i2", playlistId: "list-p1", metadataId: "m-2000", position: 1 },
		{ id: "i3", playlistId: "list-p2", metadataId: "m-1999", position: 0 },
	]);
	await client.insert(schema.watchedHistory).values([
		{
			id: "h1",
			profileId: "p1",
			mediaFileId: "f-1990",
			watchedAt: new Date(5_000 * 1_000),
			isFullWatch: true,
		},
		{
			id: "h2",
			profileId: "p1",
			mediaFileId: "f-2020-short",
			watchedAt: new Date(8_000 * 1_000),
			isFullWatch: true,
		},
		{
			id: "h3",
			profileId: "p2",
			mediaFileId: "f-1999",
			watchedAt: new Date(6_000 * 1_000),
			isFullWatch: true,
		},
	]);
}

async function idsOf(query: Parameters<typeof metadataRepository.findPage>[0]): Promise<string[]> {
	const page = await metadataRepository.findPage({ ...query, limit: 10 });

	return page.data.map((row) => row.id).toSorted();
}

describe("metadata catalog filters", () => {
	test("q matches a title prefix, an original title and an exact id through FTS", async () => {
		await seedCatalog();

		expect(await idsOf({ q: "Ninet" })).toEqual(["m-1990"]);
		expect(await idsOf({ q: "Original" })).toEqual(["m-2020"]);
		expect(await idsOf({ q: "m-2000" })).toEqual(["m-2000"]);
	});

	test("decade spans the first and last day of that decade only", async () => {
		await seedCatalog();

		expect(await idsOf({ decade: 1990 })).toEqual(["m-1990", "m-1999"]);
		expect(await idsOf({ decade: 2000 })).toEqual(["m-2000"]);
	});

	test("releaseDateFrom and releaseDateTo bound release dates inclusively", async () => {
		await seedCatalog();

		expect(await idsOf({ releaseDateFrom: "1990-01-01", releaseDateTo: "1999-12-31" })).toEqual(["m-1990", "m-1999"]);
		expect(await idsOf({ releaseDateFrom: "2000-01-01" })).toEqual(["m-2000", "m-2020"]);
	});

	test("addedFrom and addedTo bound the maintained presence stamp", async () => {
		await seedCatalog();

		expect(await idsOf({ addedFrom: "1970-01-01T00:30:00.000Z" })).toEqual(["m-1999", "m-2020"]);
		expect(await idsOf({ addedTo: "1970-01-01T00:20:00.000Z" })).toEqual(["m-1990"]);
	});

	test("hasPoster keeps true and false separate", async () => {
		await seedCatalog();

		expect(await idsOf({ hasPoster: true })).toEqual(["m-1990", "m-2020"]);
		expect(await idsOf({ hasPoster: false })).toEqual(["m-1999", "m-2000"]);
	});

	test("available reads the same presence stamp as an explicit filter", async () => {
		await seedCatalog();

		expect(await idsOf({ available: true })).toEqual(["m-1990", "m-1999", "m-2020"]);
		expect(await idsOf({ available: false })).toEqual(["m-2000"]);
	});

	test("originCountry matches exactly and statuses accepts a comma-separated list", async () => {
		await seedCatalog();

		expect(await idsOf({ originCountry: "US" })).toEqual(["m-1990", "m-2000"]);
		expect(await idsOf({ statuses: "released,upcoming" })).toEqual(["m-1990", "m-1999", "m-2000", "m-2020"]);
		expect(await idsOf({ statuses: "upcoming" })).toEqual(["m-2000"]);
	});

	test("genreMode all requires every selected genre, any keeps the default", async () => {
		await seedCatalog();

		expect(await idsOf({ genreIds: "g-action,g-drama", genreMode: "all" })).toEqual(["m-1990"]);
		expect(await idsOf({ genreIds: "g-action,g-drama" })).toEqual(["m-1990", "m-1999", "m-2020"]);
		expect(await idsOf({ genreIds: "g-action,g-drama", genreMode: "any" })).toEqual(["m-1990", "m-1999", "m-2020"]);
	});

	test("genreMode all with a repeated genre id matches no title", async () => {
		await seedCatalog();

		expect(await idsOf({ genreIds: "g-action,g-action", genreMode: "all" })).toEqual([]);
		expect(await idsOf({ genreIds: "g-action,g-drama,g-action", genreMode: "all" })).toEqual([]);
	});

	test("genreMode all with one genre matches its titles and with three genres matches none", async () => {
		await seedCatalog();

		expect(await idsOf({ genreIds: "g-comedy", genreMode: "all" })).toEqual(["m-2020"]);
		expect(await idsOf({ genreIds: "g-action,g-drama,g-comedy", genreMode: "all" })).toEqual([]);
	});

	test("excludeGenreIds removes titles carrying any excluded genre", async () => {
		await seedCatalog();

		expect(await idsOf({ excludeGenreIds: "g-action" })).toEqual(["m-2000", "m-2020"]);
	});

	test("ratingFrom and ratingTo compare the stored 10-point rating summary", async () => {
		await seedCatalog();

		expect(await idsOf({ ratingFrom: 7 })).toEqual(["m-1990", "m-2020"]);
		expect(await idsOf({ ratingTo: 7 })).toEqual(["m-1999"]);
	});

	test("runtimeFrom and runtimeTo match any linked file", async () => {
		await seedCatalog();

		expect(await idsOf({ runtimeFrom: 150 })).toEqual(["m-2020"]);
		expect(await idsOf({ runtimeTo: 70 })).toEqual(["m-2020"]);
	});

	test("default-list membership is scoped to the injected profile", async () => {
		await seedCatalog();

		expect(await idsOf({ inDefaultList: { profileId: "p1", enabled: true } })).toEqual(["m-1990", "m-2000"]);
		expect(await idsOf({ inDefaultList: { profileId: "p1", enabled: false } })).toEqual(["m-1999", "m-2020"]);
		expect(await idsOf({ inDefaultList: { profileId: "p2", enabled: true } })).toEqual(["m-1999"]);
	});

	test("lastWatchedFrom and lastWatchedTo use the injected profile's history", async () => {
		await seedCatalog();

		const from = "1970-01-01T01:23:20.000Z";
		const to = "1970-01-01T02:13:20.000Z";
		expect(await idsOf({ lastWatchedFrom: { profileId: "p1", date: from } })).toEqual(["m-1990", "m-2020"]);
		expect(await idsOf({ lastWatchedTo: { profileId: "p1", date: to } })).toEqual(["m-1990", "m-2020"]);
		expect(
			await idsOf({
				lastWatchedFrom: { profileId: "p1", date: from },
				lastWatchedTo: { profileId: "p1", date: to },
			}),
		).toEqual(["m-1990", "m-2020"]);
		expect(await idsOf({ lastWatchedFrom: { profileId: "p2", date: from } })).toEqual(["m-1999"]);
	});
});

describe("metadata indexed equality filters", () => {
	test("status filter keeps the default title order and the matching total", async () => {
		await seedCatalog();

		const page = await metadataRepository.findPage({ status: "released", limit: 10 });

		expect(page.data.map((row) => row.id)).toEqual(["m-1990", "m-1999", "m-2020"]);
		expect(page.total).toBe(3);
	});

	test("originCountry filter keeps the default title order and the matching total", async () => {
		await seedCatalog();

		const page = await metadataRepository.findPage({ originCountry: "US", limit: 10 });

		expect(page.data.map((row) => row.id)).toEqual(["m-1990", "m-2000"]);
		expect(page.total).toBe(2);
	});
});

const FINAL_DAY = "2024-01-31T23:59:59.000Z";
const NEXT_DAY = "2024-02-01T00:00:00.000Z";

/** Two titles added and watched one second apart across the end of a day. */
async function seedDateBoundaryCatalog(): Promise<void> {
	const client = db.client();
	await client.insert(schema.users).values({ id: "date-user", name: "Date", email: "date@example.test", emailVerified: true });
	await client.insert(schema.profiles).values({ id: "date-profile", userId: "date-user", name: "Date Viewer" });
	await client.insert(schema.libraries).values({ id: "date-lib", name: "Date Library", type: "movies" });
	await client.insert(schema.metadata).values([
		{
			id: "m-final-day",
			stableKey: "m-final-day",
			title: "Final Day",
			type: "movie",
			releaseDate: "2024-01-01",
			latestMediaCreatedAt: new Date(FINAL_DAY),
		},
		{
			id: "m-next-day",
			stableKey: "m-next-day",
			title: "Next Day",
			type: "movie",
			releaseDate: "2024-02-01",
			latestMediaCreatedAt: new Date(NEXT_DAY),
		},
	]);
	await client.insert(schema.movies).values([
		{ id: "movie-final-day", stableKey: "movie-final-day", metadataId: "m-final-day" },
		{ id: "movie-next-day", stableKey: "movie-next-day", metadataId: "m-next-day" },
	]);
	await client.insert(schema.mediaFiles).values([
		{
			id: "f-final-day",
			libraryId: "date-lib",
			metadataId: "m-final-day",
			movieId: "movie-final-day",
			fileName: "final.mkv",
			filePath: "/date/final.mkv",
		},
		{
			id: "f-next-day",
			libraryId: "date-lib",
			metadataId: "m-next-day",
			movieId: "movie-next-day",
			fileName: "next.mkv",
			filePath: "/date/next.mkv",
		},
	]);
	await client.insert(schema.watchedHistory).values([
		{ id: "h-final-day", profileId: "date-profile", mediaFileId: "f-final-day", watchedAt: new Date(FINAL_DAY), isFullWatch: true },
		{ id: "h-next-day", profileId: "date-profile", mediaFileId: "f-next-day", watchedAt: new Date(NEXT_DAY), isFullWatch: true },
	]);
}

describe("metadata date-only bounds", () => {
	test("a date-only addedTo includes the final day and excludes the next midnight", async () => {
		await seedDateBoundaryCatalog();

		expect(await idsOf({ addedTo: "2024-01-31" })).toEqual(["m-final-day"]);
	});

	test("a full addedTo timestamp keeps its exact bound", async () => {
		await seedDateBoundaryCatalog();

		expect(await idsOf({ addedTo: "2024-01-31T23:59:58.000Z" })).toEqual([]);
		expect(await idsOf({ addedTo: "2024-01-31T23:59:59.000Z" })).toEqual(["m-final-day"]);
	});

	test("a date-only lastWatchedTo includes the final day and excludes the next midnight", async () => {
		await seedDateBoundaryCatalog();

		expect(await idsOf({ lastWatchedTo: { profileId: "date-profile", date: "2024-01-31" } })).toEqual(["m-final-day"]);
	});

	test("a full lastWatchedTo timestamp keeps its exact bound", async () => {
		await seedDateBoundaryCatalog();

		expect(await idsOf({ lastWatchedTo: { profileId: "date-profile", date: "2024-01-31T23:59:58.000Z" } })).toEqual([]);
		expect(await idsOf({ lastWatchedTo: { profileId: "date-profile", date: "2024-01-31T23:59:59.000Z" } })).toEqual(["m-final-day"]);
	});

	test("an unparsable added or last-watched bound is rejected", async () => {
		await seedDateBoundaryCatalog();

		await expect(idsOf({ addedTo: "not-a-date" })).rejects.toMatchObject({ category: "validation", code: "validation.invalid_date" });
		await expect(idsOf({ lastWatchedTo: { profileId: "date-profile", date: "2024-02-30" } })).rejects.toMatchObject({
			category: "validation",
			code: "validation.invalid_date",
		});
	});
});

describe("metadata catalog sorting", () => {
	test("rating orders by the stored 10-point rating summary", async () => {
		await seedCatalog();
		const query = { metadataIds: "m-1990,m-1999,m-2020", limit: 10 };

		const descPage = await metadataRepository.findPage({ ...query, sortBy: "rating", sortOrder: "desc" });
		const ascPage = await metadataRepository.findPage({ ...query, sortBy: "rating", sortOrder: "asc" });

		expect(descPage.data.map((row) => row.id)).toEqual(["m-2020", "m-1990", "m-1999"]);
		expect(ascPage.data.map((row) => row.id)).toEqual(["m-1999", "m-1990", "m-2020"]);
	});

	test("runtime orders by the longest linked file", async () => {
		await seedCatalog();
		const query = { metadataIds: "m-1990,m-1999,m-2020", limit: 10 };

		const descPage = await metadataRepository.findPage({ ...query, sortBy: "runtime", sortOrder: "desc" });
		const ascPage = await metadataRepository.findPage({ ...query, sortBy: "runtime", sortOrder: "asc" });

		expect(descPage.data.map((row) => row.id)).toEqual(["m-2020", "m-1999", "m-1990"]);
		expect(ascPage.data.map((row) => row.id)).toEqual(["m-1990", "m-1999", "m-2020"]);
	});

	test("runtime puts a title with no duration last in descending order", async () => {
		await seedCatalog();

		const page = await metadataRepository.findPage({ sortBy: "runtime", sortOrder: "desc", limit: 10 });

		expect(page.data.map((row) => row.id)).toEqual(["m-2020", "m-1999", "m-1990", "m-2000"]);
	});

	test("castOrder ranks by the smallest credit order and breaks 9999 ties by id", async () => {
		await seedCatalog();

		const ascPage = await metadataRepository.findPage({ sortBy: "castOrder", sortOrder: "asc", limit: 10 });
		const descPage = await metadataRepository.findPage({ sortBy: "castOrder", sortOrder: "desc", limit: 10 });

		expect(ascPage.data.map((row) => row.id)).toEqual(["m-2020", "m-1990", "m-1999", "m-2000"]);
		expect(descPage.data.map((row) => row.id)).toEqual(["m-2000", "m-1999", "m-1990", "m-2020"]);
	});

	test("runtime pages stay deterministic when several titles share the same duration", async () => {
		await seedCatalog();
		await db.client().update(schema.metadata).set({ runtimeSeconds: 5_000 }).where(eq(schema.metadata.id, "m-1990"));
		await db.client().update(schema.metadata).set({ runtimeSeconds: 5_000 }).where(eq(schema.metadata.id, "m-1999"));

		const first = await metadataRepository.findPage({ sortBy: "runtime", sortOrder: "asc", limit: 2 });
		const second = await metadataRepository.findPage({ sortBy: "runtime", sortOrder: "asc", limit: 2, page: 2 });

		expect(first.data.map((row) => row.id)).toEqual(["m-2000", "m-1990"]);
		expect(second.data.map((row) => row.id)).toEqual(["m-1999", "m-2020"]);
	});

	test("addedAt orders by the newest linked file stamp", async () => {
		await seedCatalog();

		const page = await metadataRepository.findPage({ limit: 10, sortBy: "addedAt", sortOrder: "desc" });

		expect(page.data.map((row) => row.id)).toEqual(["m-2020", "m-1999", "m-1990", "m-2000"]);
	});
});

describe("metadata browse by first letter", () => {
	test("a letter includes titles starting with its Polish accented form and # excludes them", async () => {
		await seedCatalog();
		await db
			.client()
			.insert(schema.metadata)
			.values([
				{
					id: "m-lalka",
					stableKey: "m-lalka",
					title: "Lalka",
					titleKey: "lalka",
					sortTitleKey: "lalka",
					type: "movie" as const,
					releaseDate: "1968-01-01",
				},
				{
					id: "m-lowca",
					stableKey: "m-lowca",
					title: "Łowca androidów",
					titleKey: "lowca androidow",
					sortTitleKey: "lowca androidow",
					type: "movie" as const,
					releaseDate: "1982-01-01",
				},
				{
					id: "m-zniwa",
					stableKey: "m-zniwa",
					title: "żniwa",
					titleKey: "zniwa",
					sortTitleKey: "zniwa",
					type: "movie" as const,
					releaseDate: "2001-01-01",
				},
				{
					id: "m-eclair",
					stableKey: "m-eclair",
					title: "Éclair",
					titleKey: "eclair",
					sortTitleKey: "eclair",
					type: "movie" as const,
					releaseDate: "2022-01-01",
				},
				// No stored key: matches no letter bucket until a writer repairs it.
				{ id: "m-nullkey", stableKey: "m-nullkey", title: "November", type: "movie" as const, releaseDate: "2023-01-01" },
				{
					id: "m-1984",
					stableKey: "m-1984",
					title: "1984",
					titleKey: "1984",
					sortTitleKey: "1984",
					type: "movie" as const,
					releaseDate: "1984-01-01",
				},
			]);

		expect(await idsOf({ startsWith: "L" })).toEqual(["m-lalka", "m-lowca"]);
		expect(await idsOf({ startsWith: "l" })).toEqual(["m-lalka", "m-lowca"]);
		expect(await idsOf({ startsWith: "Z" })).toEqual(["m-zniwa"]);
		expect(await idsOf({ startsWith: "E" })).toEqual(["m-eclair"]);
		expect(await idsOf({ startsWith: "N" })).toEqual([]);
		expect(await idsOf({ startsWith: "#" })).toEqual(["m-1984"]);
	});
});
