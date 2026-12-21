// awaits: sequential-file — catalog rows are written before each rating read
import { expect, test } from "bun:test";

import { schema } from "@/integrations/drizzle-orm/database.schema";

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
	insertUserRatings,
	insertUsers,
} from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { userRatingsService } from "./user-ratings.service";

const db = useTestDatabase();
const STAMP = new Date("2026-01-01T00:00:00.000Z");

async function seedRatedTitles(): Promise<void> {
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
			createdAt: STAMP,
			updatedAt: STAMP,
			latestMediaCreatedAt: new Date("2020-06-01T00:00:00.000Z"),
		},
		{
			id: "movie-b",
			stableKey: "movie-b",
			title: "Beta Movie",
			type: "movie",
			releaseDate: "2021-02-02",
			contentRating: "PG",
			createdAt: STAMP,
			updatedAt: STAMP,
			latestMediaCreatedAt: null,
		},
	]);
	await insertGenres(client, [
		{ id: "genre-a", stableKey: "genre-a", name: "Action", createdAt: STAMP, updatedAt: STAMP },
		{ id: "genre-z", stableKey: "genre-z", name: "Zebra", createdAt: STAMP, updatedAt: STAMP },
	]);
	await insertPeople(client, [
		{ id: "person-1", stableKey: "person-1", name: "Lead Actor", createdAt: STAMP, updatedAt: STAMP },
		{ id: "person-2", stableKey: "person-2", name: "Support Actor", createdAt: STAMP, updatedAt: STAMP },
	]);
	await insertCollections(client, { id: "collection-1", stableKey: "collection-1", name: "Saga", createdAt: STAMP, updatedAt: STAMP });
	await insertCompanies(client, { id: "company-1", stableKey: "company-1", name: "Studio One", createdAt: STAMP, updatedAt: STAMP });
	await insertKeywords(client, { id: "keyword-1", stableKey: "keyword-1", name: "space", createdAt: STAMP, updatedAt: STAMP });
	await insertProviders(client, {
		id: "provider-1",
		stableKey: "provider-1",
		name: "tmdb",
		entityType: "movie",
		externalId: "42",
		createdAt: STAMP,
		updatedAt: STAMP,
	});
	// Linked reverse-id order on purpose: card genre order follows genre id, not link order.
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
			createdAt: STAMP,
			updatedAt: STAMP,
		},
		{
			id: "image-backdrop",
			stableKey: "image-backdrop",
			localPath: "backdrops/a.webp",
			contentType: "image/webp",
			width: 1280,
			height: 720,
			fileSize: 2000,
			createdAt: STAMP,
			updatedAt: STAMP,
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
	await insertUserRatings(client, [
		{
			id: "rating-b",
			profileId: "profile-1",
			metadataId: "movie-b",
			rating: 1,
			createdAt: new Date("2026-01-02T00:00:00.000Z"),
			updatedAt: STAMP,
		},
		{
			id: "rating-a",
			profileId: "profile-1",
			metadataId: "movie-a",
			rating: 2,
			createdAt: new Date("2026-01-03T00:00:00.000Z"),
			updatedAt: STAMP,
		},
	]);
}

test("a rated card without fields returns the default genres, images and rating and no cast or crew", async () => {
	await seedRatedTitles();

	const result = await userRatingsService.getRatings({ include: "metadata" }, "profile-1");
	const [row] = result.data;
	const card = row && "metadata" in row ? row.metadata : undefined;

	expect({
		genres: card?.genres.map((genre) => genre.name),
		images: card?.images.map((image) => ({ imageType: image.imageType, id: image.data?.id, width: image.data?.width })),
		rating: card?.rating,
		cast: card?.cast,
		crew: card?.crew,
	}).toEqual({
		genres: ["Action", "Zebra"],
		images: [
			{ imageType: "backdrop", id: "image-backdrop", width: 1280 },
			{ imageType: "poster", id: "image-poster", width: 500 },
		],
		rating: {
			avgScore: 7.19,
			scores: [
				{ label: "IMDb", maxValue: 10, metadataId: "movie-a", source: "imdb", url: null, value: 8, votes: 100 },
				{ label: "TMDB", maxValue: 10, metadataId: "movie-a", source: "tmdb", url: null, value: 6, votes: 10 },
			],
		},
		cast: [],
		crew: [],
	});
});

test("a rated card with fields=id returns only ids on the row and the card", async () => {
	await seedRatedTitles();

	const result = await userRatingsService.getRatings({ include: "metadata", fields: "id" }, "profile-1");
	const [row] = result.data;

	expect(row && "metadata" in row ? row.metadata : undefined).toEqual({ id: "movie-a" });
	expect(row?.id).toBe("rating-a");
	expect(Object.keys(row ?? {}).toSorted()).toEqual(["id", "metadata"]);
});

test("a rated card with narrow fields returns only the requested card fields", async () => {
	await seedRatedTitles();

	const result = await userRatingsService.getRatings({ include: "metadata", fields: "id,title,type" }, "profile-1");
	const [row] = result.data;

	expect(row && "metadata" in row ? row.metadata : undefined).toEqual({ id: "movie-a", title: "Alpha Movie", type: "movie" });
});

test("a rated card with nested genre fields returns genre names in genre id order", async () => {
	await seedRatedTitles();

	const result = await userRatingsService.getRatings({ include: "metadata", fields: "id,genres.name" }, "profile-1");

	const [row] = result.data;

	expect(row && "metadata" in row ? row.metadata : undefined).toEqual({ id: "movie-a", genres: [{ name: "Action" }, { name: "Zebra" }] });
});

test("a rated card requested with both badges at the end returns them after the other fields", async () => {
	await seedRatedTitles();

	const result = await userRatingsService.getRatings(
		{ include: "metadata", fields: "id,title,latestMediaCreatedAt,newContent" },
		"profile-1",
	);
	const [row] = result.data;
	const card = row && "metadata" in row ? row.metadata : undefined;

	expect<unknown>(card).toEqual({
		id: "movie-a",
		title: "Alpha Movie",
		latestMediaCreatedAt: "2020-06-01T00:00:00.000Z",
		newContent: null,
	});
	expect(Object.keys(card ?? {})).toEqual(["id", "title", "latestMediaCreatedAt", "newContent"]);
});

test("a rated card requested with only the media timestamp returns it in the requested position and no badge", async () => {
	await seedRatedTitles();

	const result = await userRatingsService.getRatings({ include: "metadata", fields: "id,latestMediaCreatedAt,title" }, "profile-1");
	const [row] = result.data;
	const card = row && "metadata" in row ? row.metadata : undefined;

	expect<unknown>(card).toEqual({
		id: "movie-a",
		latestMediaCreatedAt: "2020-06-01T00:00:00.000Z",
		title: "Alpha Movie",
	});
	expect(Object.keys(card ?? {})).toEqual(["id", "latestMediaCreatedAt", "title"]);
});

test("a rated card requested with only the new-content badge in the middle returns it in the requested position and no timestamp", async () => {
	await seedRatedTitles();

	const result = await userRatingsService.getRatings({ include: "metadata", fields: "id,newContent,title" }, "profile-1");
	const [row] = result.data;
	const card = row && "metadata" in row ? row.metadata : undefined;

	expect<unknown>(card).toEqual({
		id: "movie-a",
		newContent: null,
		title: "Alpha Movie",
	});
	expect(Object.keys(card ?? {})).toEqual(["id", "newContent", "title"]);
});

test("a rated card with nested image fields returns image types and widths in image type order", async () => {
	await seedRatedTitles();

	const result = await userRatingsService.getRatings({ include: "metadata", fields: "id,images.imageType,images.data.width" }, "profile-1");

	const [row] = result.data;

	expect(row && "metadata" in row ? row.metadata : undefined).toEqual({
		id: "movie-a",
		images: [
			{ imageType: "backdrop", data: { width: 1280 } },
			{ imageType: "poster", data: { width: 500 } },
		],
	});
});

test("a rated card with fields=cast returns the stored cast", async () => {
	await seedRatedTitles();

	const result = await userRatingsService.getRatings({ include: "metadata", fields: "id,cast" }, "profile-1");
	const [row] = result.data;
	const card = row && "metadata" in row ? row.metadata : undefined;

	expect(
		card?.cast.map((credit) => ({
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

test("a rated card with nested cast fields returns roles, order and names", async () => {
	await seedRatedTitles();

	const result = await userRatingsService.getRatings(
		{ include: "metadata", fields: "id,cast.role,cast.data.name,cast.sortOrder" },
		"profile-1",
	);

	const [row] = result.data;

	expect(row && "metadata" in row ? row.metadata : undefined).toEqual({
		id: "movie-a",
		cast: [
			{ role: "lead", sortOrder: 0, data: { name: "Lead Actor" } },
			{ role: "support", sortOrder: 1, data: { name: "Support Actor" } },
		],
	});
});

test("a rated card with nested crew fields returns jobs, departments and names", async () => {
	await seedRatedTitles();

	const result = await userRatingsService.getRatings(
		{ include: "metadata", fields: "id,crew.job,crew.department,crew.data.name" },
		"profile-1",
	);

	const [row] = result.data;

	expect(row && "metadata" in row ? row.metadata : undefined).toEqual({
		id: "movie-a",
		crew: [
			{ job: "Director", department: "Directing", data: { name: "Lead Actor" } },
			{ job: "Producer", department: "Production", data: { name: "Support Actor" } },
		],
	});
});

test("a rated card with fields=rating.avgScore returns the computed average", async () => {
	await seedRatedTitles();

	const result = await userRatingsService.getRatings({ include: "metadata", fields: "id,rating.avgScore" }, "profile-1");

	const [row] = result.data;

	expect(row && "metadata" in row ? row.metadata : undefined).toEqual({ id: "movie-a", rating: { avgScore: 7.19 } });
	expect({ id: row?.id, rating: row?.rating }).toEqual({ id: "rating-a", rating: 2 });
});

test("a rated card with every relation nested returns each stored relation", async () => {
	await seedRatedTitles();

	const result = await userRatingsService.getRatings(
		{
			include: "metadata",
			fields:
				"id,collections.name,companies.name,genres.name,keywords.name,cast.data.name,crew.data.name,images.imageType,rating.avgScore,providers.name,lockedFields",
		},
		"profile-1",
	);

	const [row] = result.data;

	expect(row && "metadata" in row ? row.metadata : undefined).toEqual({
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
	expect({ id: row?.id, rating: row?.rating }).toEqual({ id: "rating-a", rating: 2 });
});

test("ratings without the metadata include return no card under fields", async () => {
	await seedRatedTitles();

	const result = await userRatingsService.getRatings({ fields: "id,rating" }, "profile-1");
	const [row] = result.data;

	expect({ id: row?.id, rating: row?.rating }).toEqual({ id: "rating-a", rating: 2 });
	expect(Object.keys(row ?? {}).toSorted()).toEqual(["id", "rating"]);
});

test("an empty ratings page with fields=cast returns no rows and a zero total", async () => {
	await seedRatedTitles();

	const result = await userRatingsService.getRatings({ include: "metadata", fields: "id,cast" }, "profile-empty");

	expect(result.data).toEqual([]);
	expect(result.total).toBe(0);
});
