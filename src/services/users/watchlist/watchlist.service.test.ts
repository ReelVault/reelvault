import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { HydratedWatchlistItemSchema, PaginatedResponseSchema } from "@reelvault/sdk/common";
import { Value } from "@sinclair/typebox/value";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { clearPolicyState, insertPolicyProfiles } from "../../../../tests/helpers/kids-policy.fixture";
import {
	insertCollections,
	insertCompanies,
	insertGenres,
	insertKeywords,
	insertMetadata,
	insertMetadataCast,
	insertMetadataCrew,
	insertPeople,
	insertProfiles,
	insertProviders,
	insertUsers,
	insertWatchlist,
	selectWatchlist,
} from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../../tests/helpers/wait.helper";
import { watchlistService } from "./watchlist.service";

const db = useTestDatabase();

async function seedProfileWithTitles(titleIds: string[]): Promise<void> {
	const client = db.client();
	await insertUsers(client, { id: "user-1", name: "User", email: "user@example.com", emailVerified: true });
	await insertProfiles(client, { id: "profile-1", userId: "user-1", name: "Default" });
	for (const id of titleIds) {
		await insertMetadata(client, { id, stableKey: id, title: `Title ${id}`, type: "movie", releaseDate: "2020-01-01" });
	}
}

async function watchlistMetadataIds(): Promise<string[]> {
	const rows = await selectWatchlist(db.client());

	return rows.map((row) => row.metadataId).toSorted();
}

describe("WatchlistService getAll", () => {
	test("a hydrated watchlist projects the card to the requested fields while the row stays complete", async () => {
		await seedProfileWithTitles(["metadata-1"]);
		await watchlistService.add("metadata-1", "profile-1");

		const result = await watchlistService.getAll({ fields: "id,title", hydrate: true }, "profile-1");
		const [item] = result.data;
		const metadata = item && "metadata" in item ? item.metadata : undefined;

		// The row stays full in hydrate mode — `fields` projects the card only.
		expect(metadata).toEqual({ id: "metadata-1", title: "Title metadata-1" });
		expect(Object.keys(metadata ?? {}).toSorted()).toEqual(["id", "title"]);
		expect(Object.keys(item ?? {}).toSorted()).toEqual(["createdAt", "id", "metadata", "metadataId", "profileId", "updatedAt"]);
		expect(item).toEqual(
			expect.objectContaining({
				profileId: "profile-1",
				metadataId: "metadata-1",
			}),
		);
	});

	test("a non-hydrated watchlist page projects each row to the requested fields", async () => {
		await seedProfileWithTitles(["metadata-1", "metadata-2"]);
		const stamp = new Date("2026-01-01T00:00:00.000Z");
		await insertWatchlist(db.client(), [
			{ id: "wl-1", profileId: "profile-1", metadataId: "metadata-1", createdAt: stamp, updatedAt: stamp },
			{ id: "wl-2", profileId: "profile-1", metadataId: "metadata-2", createdAt: stamp, updatedAt: stamp },
		]);

		const result = await watchlistService.getAll({ fields: "id,metadataId" }, "profile-1");

		const rows = result.data.map((item) => ({ id: item.id, metadataId: item.metadataId })).toSorted((a, b) => a.id.localeCompare(b.id));
		expect(rows).toEqual([
			{ id: "wl-1", metadataId: "metadata-1" },
			{ id: "wl-2", metadataId: "metadata-2" },
		]);
		expect(Object.keys(result.data[0] ?? {}).toSorted()).toEqual(["id", "metadataId"]);
	});

	test("an empty watchlist page with fields returns no rows", async () => {
		await seedProfileWithTitles([]);

		const result = await watchlistService.getAll({ fields: "id,metadataId" }, "profile-1");

		expect(result.data).toEqual([]);
	});

	test("a hydrated watchlist without fields returns the full card", async () => {
		// The route validates against this union — a projection that drops
		// profileId/updatedAt used to fail response validation with a cryptic 400.
		await seedProfileWithTitles(["metadata-1"]);
		await watchlistService.add("metadata-1", "profile-1");

		const result = await watchlistService.getAll({ hydrate: true }, "profile-1");

		expect(result.data).toEqual([
			expect.objectContaining({
				profileId: "profile-1",
				metadataId: "metadata-1",
				metadata: expect.objectContaining({
					id: "metadata-1",
					title: "Title metadata-1",
					type: "movie",
					releaseDate: "2020-01-01",
					stableKey: "metadata-1",
				}),
			}),
		]);
		expect(Value.Check(PaginatedResponseSchema(HydratedWatchlistItemSchema), result)).toBeTrue();
	});
});

const CARD_STAMP = new Date("2026-01-01T00:00:00.000Z");

async function seedRichWatchlist(): Promise<void> {
	const client = db.client();
	await insertUsers(client, { id: "user-1", name: "User", email: "user@example.com", emailVerified: true });
	await insertProfiles(client, [
		{ id: "profile-1", userId: "user-1", name: "Default" },
		{ id: "profile-empty", userId: "user-1", name: "Empty" },
	]);
	await insertMetadata(client, [
		{
			id: "movie-a",
			stableKey: "movie-a",
			title: "Alpha Movie",
			type: "movie",
			releaseDate: "2020-01-01",
			contentRating: "PG",
			createdAt: CARD_STAMP,
			updatedAt: CARD_STAMP,
			latestMediaCreatedAt: new Date("2020-06-01T00:00:00.000Z"),
		},
		{
			id: "movie-b",
			stableKey: "movie-b",
			title: "Beta Movie",
			type: "movie",
			releaseDate: "2021-02-02",
			contentRating: "PG",
			createdAt: CARD_STAMP,
			updatedAt: CARD_STAMP,
			latestMediaCreatedAt: null,
		},
	]);
	await insertGenres(client, [
		{ id: "genre-a", stableKey: "genre-a", name: "Action", createdAt: CARD_STAMP, updatedAt: CARD_STAMP },
		{ id: "genre-z", stableKey: "genre-z", name: "Zebra", createdAt: CARD_STAMP, updatedAt: CARD_STAMP },
	]);
	await insertPeople(client, [
		{ id: "person-1", stableKey: "person-1", name: "Lead Actor", createdAt: CARD_STAMP, updatedAt: CARD_STAMP },
		{ id: "person-2", stableKey: "person-2", name: "Support Actor", createdAt: CARD_STAMP, updatedAt: CARD_STAMP },
	]);
	await insertCollections(client, {
		id: "collection-1",
		stableKey: "collection-1",
		name: "Saga",
		createdAt: CARD_STAMP,
		updatedAt: CARD_STAMP,
	});
	await insertCompanies(client, {
		id: "company-1",
		stableKey: "company-1",
		name: "Studio One",
		createdAt: CARD_STAMP,
		updatedAt: CARD_STAMP,
	});
	await insertKeywords(client, { id: "keyword-1", stableKey: "keyword-1", name: "space", createdAt: CARD_STAMP, updatedAt: CARD_STAMP });
	await insertProviders(client, {
		id: "provider-1",
		stableKey: "provider-1",
		name: "tmdb",
		entityType: "movie",
		externalId: "42",
		createdAt: CARD_STAMP,
		updatedAt: CARD_STAMP,
	});
	await client.insert(schema.metadataGenres).values([
		{ metadataId: "movie-a", genreId: "genre-z" },
		{ metadataId: "movie-a", genreId: "genre-a" },
	]);
	await client.insert(schema.metadataCollections).values([{ metadataId: "movie-a", collectionId: "collection-1", sortOrder: 0 }]);
	await client.insert(schema.metadataCompanies).values([{ metadataId: "movie-a", companyId: "company-1" }]);
	await client.insert(schema.metadataKeywords).values([{ metadataId: "movie-a", keywordId: "keyword-1" }]);
	await client.insert(schema.metadataProviders).values([{ metadataId: "movie-a", providerId: "provider-1" }]);
	await client.insert(schema.metadataLockedFields).values([{ metadataId: "movie-a", field: "title" }]);
	await insertMetadataCast(client, [
		{ metadataId: "movie-a", personId: "person-2", role: "support", character: "Sidekick", sortOrder: 1 },
		{ metadataId: "movie-a", personId: "person-1", role: "lead", character: "Hero", sortOrder: 0 },
	]);
	await insertMetadataCrew(client, [
		{ metadataId: "movie-a", personId: "person-2", job: "Producer", department: "Production" },
		{ metadataId: "movie-a", personId: "person-1", job: "Director", department: "Directing" },
	]);
	await client.insert(schema.images).values([
		{
			id: "image-poster",
			stableKey: "image-poster",
			localPath: "posters/a.webp",
			contentType: "image/webp",
			width: 500,
			height: 750,
			fileSize: 1000,
			createdAt: CARD_STAMP,
			updatedAt: CARD_STAMP,
		},
		{
			id: "image-backdrop",
			stableKey: "image-backdrop",
			localPath: "backdrops/a.webp",
			contentType: "image/webp",
			width: 1280,
			height: 720,
			fileSize: 2000,
			createdAt: CARD_STAMP,
			updatedAt: CARD_STAMP,
		},
	]);
	await client.insert(schema.metadataImages).values([
		{ metadataId: "movie-a", imageId: "image-poster", imageType: "poster" },
		{ metadataId: "movie-a", imageId: "image-backdrop", imageType: "backdrop" },
	]);
	await client.insert(schema.metadataRatings).values([
		{ metadataId: "movie-a", source: "tmdb", label: "TMDB", value: 6, votes: 10, maxValue: 10, url: null },
		{ metadataId: "movie-a", source: "imdb", label: "IMDb", value: 8, votes: 100, maxValue: 10, url: null },
	]);
	await insertWatchlist(client, [
		{ id: "wl-b", profileId: "profile-1", metadataId: "movie-b", createdAt: new Date("2026-01-02T00:00:00.000Z"), updatedAt: CARD_STAMP },
		{ id: "wl-a", profileId: "profile-1", metadataId: "movie-a", createdAt: new Date("2026-01-03T00:00:00.000Z"), updatedAt: CARD_STAMP },
	]);
}

describe("WatchlistService hydrated card fields", () => {
	test("a hydrated card with fields=id returns only the card id while the row stays complete", async () => {
		await seedRichWatchlist();

		const result = await watchlistService.getAll({ hydrate: true, fields: "id" }, "profile-1");
		const [item] = result.data;
		const metadata = item && "metadata" in item ? item.metadata : undefined;

		expect(metadata).toEqual({ id: "movie-a" });
		expect(Object.keys(item ?? {}).toSorted()).toEqual(["createdAt", "id", "metadata", "metadataId", "profileId", "updatedAt"]);
	});

	test("a hydrated card with fields=cast returns the stored cast", async () => {
		await seedRichWatchlist();

		const result = await watchlistService.getAll({ hydrate: true, fields: "id,cast" }, "profile-1");
		const [item] = result.data;
		const metadata = item && "metadata" in item ? item.metadata : undefined;

		expect(
			metadata?.cast.map((credit) => ({
				role: credit.role,
				character: credit.character,
				sortOrder: credit.sortOrder,
				personId: credit.data?.id,
				name: credit.data?.name,
			})),
		).toEqual([
			{ role: "lead", character: "Hero", sortOrder: 0, personId: "person-1", name: "Lead Actor" },
			{ role: "support", character: "Sidekick", sortOrder: 1, personId: "person-2", name: "Support Actor" },
		]);
	});

	test("a hydrated card with nested genre fields returns genre names in genre id order", async () => {
		await seedRichWatchlist();

		const result = await watchlistService.getAll({ hydrate: true, fields: "id,genres.name" }, "profile-1");
		const [item] = result.data;
		const metadata = item && "metadata" in item ? item.metadata : undefined;

		expect(metadata).toEqual({ id: "movie-a", genres: [{ name: "Action" }, { name: "Zebra" }] });
	});

	test("a hydrated card with nested image fields returns image types and widths in image type order", async () => {
		await seedRichWatchlist();

		const result = await watchlistService.getAll({ hydrate: true, fields: "id,images.imageType,images.data.width" }, "profile-1");
		const [item] = result.data;
		const metadata = item && "metadata" in item ? item.metadata : undefined;

		expect(metadata).toEqual({
			id: "movie-a",
			images: [
				{ imageType: "backdrop", data: { width: 1280 } },
				{ imageType: "poster", data: { width: 500 } },
			],
		});
	});

	test("a hydrated card requested with both badges at the end returns them after the other fields", async () => {
		await seedRichWatchlist();

		const result = await watchlistService.getAll({ hydrate: true, fields: "id,title,latestMediaCreatedAt,newContent" }, "profile-1");
		const [item] = result.data;
		const metadata = item && "metadata" in item ? item.metadata : undefined;

		expect<unknown>(metadata).toEqual({
			id: "movie-a",
			title: "Alpha Movie",
			latestMediaCreatedAt: "2020-06-01T00:00:00.000Z",
			newContent: null,
		});
		expect(Object.keys(metadata ?? {})).toEqual(["id", "title", "latestMediaCreatedAt", "newContent"]);
	});

	test("a hydrated card requested with only the media timestamp returns it in the requested position and no badge", async () => {
		await seedRichWatchlist();

		const result = await watchlistService.getAll({ hydrate: true, fields: "id,latestMediaCreatedAt,title" }, "profile-1");
		const [item] = result.data;
		const metadata = item && "metadata" in item ? item.metadata : undefined;

		expect<unknown>(metadata).toEqual({
			id: "movie-a",
			latestMediaCreatedAt: "2020-06-01T00:00:00.000Z",
			title: "Alpha Movie",
		});
		expect(Object.keys(metadata ?? {})).toEqual(["id", "latestMediaCreatedAt", "title"]);
	});

	test("a hydrated card requested with only the new-content badge in the middle returns it in the requested position and no timestamp", async () => {
		await seedRichWatchlist();

		const result = await watchlistService.getAll({ hydrate: true, fields: "id,newContent,title" }, "profile-1");
		const [item] = result.data;
		const metadata = item && "metadata" in item ? item.metadata : undefined;

		expect<unknown>(metadata).toEqual({
			id: "movie-a",
			newContent: null,
			title: "Alpha Movie",
		});
		expect(Object.keys(metadata ?? {})).toEqual(["id", "newContent", "title"]);
	});

	test("a hydrated card requested with a nested badge path returns the badge value at the requested position", async () => {
		await seedRichWatchlist();

		const result = await watchlistService.getAll({ hydrate: true, fields: "newContent.foo,id" }, "profile-1");
		const [item] = result.data;
		const metadata = item && "metadata" in item ? item.metadata : undefined;

		expect<unknown>(Object.entries(metadata ?? {})).toEqual([
			["newContent", null],
			["id", "movie-a"],
		]);
	});
});

describe("WatchlistService hydrated card relation fields", () => {
	test("a hydrated card with nested crew fields returns jobs, departments and names", async () => {
		await seedRichWatchlist();

		const result = await watchlistService.getAll({ hydrate: true, fields: "id,crew.job,crew.department,crew.data.name" }, "profile-1");
		const [item] = result.data;
		const metadata = item && "metadata" in item ? item.metadata : undefined;

		expect(metadata).toEqual({
			id: "movie-a",
			crew: [
				{ job: "Director", department: "Directing", data: { name: "Lead Actor" } },
				{ job: "Producer", department: "Production", data: { name: "Support Actor" } },
			],
		});
	});

	test("a hydrated card with fields=rating.avgScore returns the computed average", async () => {
		await seedRichWatchlist();

		const result = await watchlistService.getAll({ hydrate: true, fields: "id,rating.avgScore" }, "profile-1");
		const [item] = result.data;
		const metadata = item && "metadata" in item ? item.metadata : undefined;

		expect(metadata).toEqual({ id: "movie-a", rating: { avgScore: 7.19 } });
	});

	test("a hydrated card with every relation nested returns each stored relation", async () => {
		await seedRichWatchlist();

		const result = await watchlistService.getAll(
			{
				hydrate: true,
				fields:
					"id,collections.name,companies.name,genres.name,keywords.name,cast.data.name,crew.data.name,images.imageType,rating.avgScore,providers.name,lockedFields",
			},
			"profile-1",
		);
		const [item] = result.data;
		const metadata = item && "metadata" in item ? item.metadata : undefined;

		expect(metadata).toEqual({
			id: "movie-a",
			collections: [{ name: "Saga" }],
			companies: [{ name: "Studio One" }],
			genres: [{ name: "Action" }, { name: "Zebra" }],
			keywords: [{ name: "space" }],
			cast: [{ data: { name: "Lead Actor" } }, { data: { name: "Support Actor" } }],
			crew: [{ data: { name: "Lead Actor" } }, { data: { name: "Support Actor" } }],
			images: [{ imageType: "backdrop" }, { imageType: "poster" }],
			rating: { avgScore: 7.19 },
			providers: [{ name: "tmdb" }],
			lockedFields: ["title"],
		});
	});

	test("an empty hydrated watchlist page with fields=cast returns no rows", async () => {
		await seedRichWatchlist();

		const result = await watchlistService.getAll({ hydrate: true, fields: "id,cast" }, "profile-empty");

		expect(result.data).toEqual([]);
	});
});

describe("WatchlistService add and status checks", () => {
	test("adding a title reports it as added and stores the row", async () => {
		await seedProfileWithTitles(["metadata-1"]);

		expect(await watchlistService.add("metadata-1", "profile-1")).toEqual({ success: true, added: true });
		expect(await watchlistMetadataIds()).toEqual(["metadata-1"]);
	});

	test("status checks are capped at 500 ids", async () => {
		await seedProfileWithTitles([]);
		const ids = Array.from({ length: 501 }, (_, index) => `metadata-${index}`);

		const { statuses } = await watchlistService.getStatuses(ids, "profile-1");

		expect(statuses).toHaveLength(500);
		expect(statuses[0]).toEqual({ metadataId: "metadata-0", inWatchlist: false });
	});
});

describe("WatchlistService add", () => {
	test("an unknown title is a 404, not an FK violation", async () => {
		await seedProfileWithTitles([]);

		await expect(watchlistService.add("metadata-missing", "profile-1")).rejects.toMatchObject({
			code: "entity.not_found",
			params: { entityType: "Metadata", entityId: "metadata-missing" },
		});
		expect(await watchlistMetadataIds()).toEqual([]);
	});
});

describe("WatchlistService bulk update and clear", () => {
	test("adds the catalog titles once and removes the listed ones in one batch", async () => {
		await seedProfileWithTitles(["metadata-1", "metadata-2", "metadata-3"]);
		await watchlistService.add("metadata-3", "profile-1");

		const result = await watchlistService.bulkUpdate(
			{ add: ["metadata-1", "metadata-2", "metadata-1"], remove: ["metadata-3"] },
			"profile-1",
		);

		expect(result).toEqual({ success: true, added: 2, removed: 1 });
		expect(await watchlistMetadataIds()).toEqual(["metadata-1", "metadata-2"]);
	});

	test("refuses the whole batch when one title is missing from the catalog", async () => {
		await seedProfileWithTitles(["metadata-1"]);

		await expect(watchlistService.bulkUpdate({ add: ["metadata-1", "metadata-missing"] }, "profile-1")).rejects.toMatchObject({
			code: "entity.not_found",
			params: { entityType: "Metadata", entityId: "metadata-missing" },
		});
		expect(await watchlistMetadataIds()).toEqual([]);
	});

	test("rejects a title that is both added and removed, and changes nothing", async () => {
		await seedProfileWithTitles(["metadata-1"]);

		await expect(watchlistService.bulkUpdate({ add: ["metadata-1"], remove: ["metadata-1"] }, "profile-1")).rejects.toMatchObject({
			code: "watchlist.bulk_conflict",
		});
		expect(await watchlistMetadataIds()).toEqual([]);
	});

	test("clearing announces every removed title", async () => {
		await seedProfileWithTitles(["metadata-1", "metadata-2"]);
		await watchlistService.bulkUpdate({ add: ["metadata-1", "metadata-2"] }, "profile-1");
		const cleared: string[][] = [];
		const unsubscribe = pluginEventBus.on("watchlist-observer", "watchlist.changed", (payload) => {
			if (payload.action === "cleared") cleared.push(payload.metadataIds);
		});

		try {
			expect(await watchlistService.clear("profile-1")).toEqual({ success: true, removed: 2 });
			await waitFor(() => cleared.length === 1);
		} finally {
			unsubscribe();
		}

		expect(cleared).toEqual([["metadata-1", "metadata-2"]]);
		expect(await watchlistMetadataIds()).toEqual([]);
	});
});

describe("WatchlistService rating ceiling", () => {
	beforeEach(async () => {
		await insertPolicyProfiles(db.client());
		await insertMetadata(db.client(), [
			{ id: "movie-g", stableKey: "movie-g", title: "G", type: "movie", releaseDate: "2020-01-01", contentRating: "G" },
			{ id: "movie-padded-pg", stableKey: "movie-padded-pg", title: "PG", type: "movie", releaseDate: "2020-01-01", contentRating: " PG " },
			{ id: "movie-r", stableKey: "movie-r", title: "R", type: "movie", releaseDate: "2020-01-01", contentRating: "R" },
		]);
	});

	afterEach(clearPolicyState);

	test("adding a title above the ceiling is refused and stores nothing", async () => {
		await expect(watchlistService.add("movie-r", "profile-kids")).rejects.toMatchObject({
			category: "not_found",
			code: "entity.not_found",
			params: { entityType: "Metadata", entityId: "movie-r" },
		});
		expect(await watchlistMetadataIds()).toEqual([]);
	});

	test("a title the ceiling now hides can still be taken off the watchlist", async () => {
		await insertWatchlist(db.client(), { profileId: "profile-kids", metadataId: "movie-r" });

		await watchlistService.remove("movie-r", "profile-kids");
		expect(await watchlistMetadataIds()).toEqual([]);
	});

	test("a bulk add is refused whole when one title is above the ceiling", async () => {
		await expect(watchlistService.bulkUpdate({ add: ["movie-g", "movie-r"] }, "profile-kids")).rejects.toMatchObject({
			code: "entity.not_found",
			params: { entityType: "Metadata", entityId: "movie-r" },
		});
		expect(await watchlistMetadataIds()).toEqual([]);
	});

	test("a restricted profile stores an allowed title, including a padded rating", async () => {
		await watchlistService.add("movie-padded-pg", "profile-kids");
		await watchlistService.add("movie-g", "profile-kids");

		expect(await watchlistMetadataIds()).toEqual(["movie-g", "movie-padded-pg"]);
	});

	test("an unrestricted profile stores a title above the kids ceiling", async () => {
		await watchlistService.add("movie-r", "profile-adult");

		expect(await watchlistMetadataIds()).toEqual(["movie-r"]);
	});
});
