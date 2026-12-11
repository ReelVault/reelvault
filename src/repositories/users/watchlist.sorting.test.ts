import { beforeEach, describe, expect, test } from "bun:test";
import { insertMetadata, insertProfiles, insertUsers, insertWatchlist } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { watchlistRepository } from "./watchlist.repository";

const db = useTestDatabase();

// Watchlist rows can outlive their catalog title (the hydration path drops them).
// Those orphans are the rows whose metadata sort keys read back as NULL.
beforeEach(() => {
	db.sqlite().run("PRAGMA foreign_keys = OFF");
});

async function seedProfile(): Promise<void> {
	const client = db.client();
	await insertUsers(client, { id: "user-1", name: "User", email: "user@example.com", emailVerified: true });
	await insertProfiles(client, { id: "profile-1", userId: "user-1", name: "Default" });
}

async function seedWatchlist(): Promise<void> {
	await seedProfile();
	const client = db.client();
	await insertMetadata(client, [
		{ id: "m-1", stableKey: "m-1", title: "alpha", type: "movie", releaseDate: "2020-12-31" },
		{ id: "m-2", stableKey: "m-2", title: "Beta", type: "movie", releaseDate: "2018-05-10" },
		{ id: "m-3", stableKey: "m-3", title: "gamma", type: "movie", releaseDate: "2020-02-01" },
		{ id: "m-4", stableKey: "m-4", title: "Delta", type: "movie", releaseDate: "2015-09-09" },
		{ id: "m-5", stableKey: "m-5", title: "epsilon", type: "movie", releaseDate: "2019-07-19" },
	]);
	await insertWatchlist(client, [
		{ id: "w-1", profileId: "profile-1", metadataId: "m-1", createdAt: new Date(6_000), updatedAt: new Date(1_000) },
		{ id: "w-2", profileId: "profile-1", metadataId: "m-2", createdAt: new Date(5_000), updatedAt: new Date(2_000) },
		{ id: "w-3", profileId: "profile-1", metadataId: "m-3", createdAt: new Date(4_000), updatedAt: new Date(3_000) },
		{ id: "w-4", profileId: "profile-1", metadataId: "m-4", createdAt: new Date(3_000), updatedAt: new Date(4_000) },
		{ id: "w-5", profileId: "profile-1", metadataId: "m-5", createdAt: new Date(2_000), updatedAt: new Date(5_000) },
		// Inserted out of id order: a null sort key must fall back to the id, not to insertion order.
		{ id: "w-7", profileId: "profile-1", metadataId: "m-missing-7", createdAt: new Date(7_000), updatedAt: new Date(7_000) },
		{ id: "w-6", profileId: "profile-1", metadataId: "m-missing-6", createdAt: new Date(1_000), updatedAt: new Date(6_000) },
	]);
}

type SortKey = "title" | "year" | "releaseDate" | "createdAt" | "updatedAt";

async function sortedIds(sortBy: SortKey, sortOrder: "asc" | "desc"): Promise<string[]> {
	const page = await watchlistRepository.findPage({ profileId: "profile-1", limit: 10, sortBy, sortOrder });

	return page.data.map((item) => item.metadataId);
}

describe("watchlistRepository.findPage metadata sorting", () => {
	test("title sorts case-insensitively and groups missing titles by id", async () => {
		await seedWatchlist();

		expect(await sortedIds("title", "asc")).toEqual(["m-missing-6", "m-missing-7", "m-1", "m-2", "m-4", "m-5", "m-3"]);
		expect(await sortedIds("title", "desc")).toEqual(["m-3", "m-5", "m-4", "m-2", "m-1", "m-missing-7", "m-missing-6"]);
	});

	test("year sorts by release year and breaks same-year ties by watchlist id", async () => {
		await seedWatchlist();

		expect(await sortedIds("year", "asc")).toEqual(["m-missing-6", "m-missing-7", "m-4", "m-2", "m-5", "m-1", "m-3"]);
		expect(await sortedIds("year", "desc")).toEqual(["m-3", "m-1", "m-5", "m-2", "m-4", "m-missing-7", "m-missing-6"]);
	});

	test("releaseDate sorts by the full date instead of the year", async () => {
		await seedWatchlist();

		expect(await sortedIds("releaseDate", "asc")).toEqual(["m-missing-6", "m-missing-7", "m-4", "m-2", "m-5", "m-3", "m-1"]);
		expect(await sortedIds("releaseDate", "desc")).toEqual(["m-1", "m-3", "m-5", "m-2", "m-4", "m-missing-7", "m-missing-6"]);
	});

	test("all-null release dates keep the id order in both directions", async () => {
		await seedProfile();
		await insertWatchlist(db.client(), [
			{ id: "w-c", profileId: "profile-1", metadataId: "m-missing-c" },
			{ id: "w-a", profileId: "profile-1", metadataId: "m-missing-a" },
			{ id: "w-b", profileId: "profile-1", metadataId: "m-missing-b" },
		]);

		expect(await sortedIds("releaseDate", "asc")).toEqual(["m-missing-a", "m-missing-b", "m-missing-c"]);
		expect(await sortedIds("releaseDate", "desc")).toEqual(["m-missing-c", "m-missing-b", "m-missing-a"]);
		expect(await sortedIds("year", "asc")).toEqual(["m-missing-a", "m-missing-b", "m-missing-c"]);
	});

	test("createdAt and updatedAt keep their own order", async () => {
		await seedWatchlist();

		expect(await sortedIds("createdAt", "asc")).toEqual(["m-missing-6", "m-5", "m-4", "m-3", "m-2", "m-1", "m-missing-7"]);
		expect(await sortedIds("createdAt", "desc")).toEqual(["m-missing-7", "m-1", "m-2", "m-3", "m-4", "m-5", "m-missing-6"]);
		expect(await sortedIds("updatedAt", "asc")).toEqual(["m-1", "m-2", "m-3", "m-4", "m-5", "m-missing-6", "m-missing-7"]);
		expect(await sortedIds("updatedAt", "desc")).toEqual(["m-missing-7", "m-missing-6", "m-5", "m-4", "m-3", "m-2", "m-1"]);
	});
});
