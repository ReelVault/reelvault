import { expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";

import { insertProfiles, insertProviders, insertUsers } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { metadataMergeRepository } from "./metadata-merge.repository";

const db = useTestDatabase();

async function insertMovie(title: string): Promise<string> {
	const [row] = await db
		.client()
		.insert(schema.metadata)
		.values({ stableKey: `merge-test-${crypto.randomUUID()}`, title, type: "movie", releaseDate: "2020-01-01" })
		.returning({ id: schema.metadata.id });
	if (!row) throw new Error("metadata insert returned no row");

	return row.id;
}

async function storedRatingValue(metadataId: string): Promise<number | null> {
	const [row] = await db
		.client()
		.select({ value: schema.metadata.ratingValue })
		.from(schema.metadata)
		.where(eq(schema.metadata.id, metadataId));

	return row?.value ?? null;
}

async function insertMovieProvider(client: ReturnType<typeof db.client>): Promise<string> {
	const [provider] = await insertProviders(client, {
		stableKey: `merge-provider-${crypto.randomUUID()}`,
		name: "tmdb",
		entityType: "movie",
		externalId: crypto.randomUUID(),
	});
	if (!provider) throw new Error("provider insert returned no row");

	return provider.id;
}

async function insertCollection(name: string): Promise<string> {
	const [row] = await db
		.client()
		.insert(schema.collections)
		.values({ stableKey: `merge-test-${crypto.randomUUID()}`, name: `${name} ${crypto.randomUUID()}` })
		.returning({ id: schema.collections.id });
	if (!row) throw new Error("collection insert returned no row");

	return row.id;
}

test("a merge moves the source's collections onto the target, keeps the target's order where both list it, and removes the source", async () => {
	const client = db.client();
	const target = await insertMovie("Target");
	const source = await insertMovie("Source");
	const onlySource = await insertCollection("Only source");
	const shared = await insertCollection("Shared");
	await client.insert(schema.metadataCollections).values([
		{ metadataId: source, collectionId: onlySource, sortOrder: 3 },
		{ metadataId: source, collectionId: shared, sortOrder: 1 },
		{ metadataId: target, collectionId: shared, sortOrder: 0 },
	]);

	await metadataMergeRepository.merge(target, source, "movie");

	const targetMemberships = await client
		.select({ collectionId: schema.metadataCollections.collectionId, sortOrder: schema.metadataCollections.sortOrder })
		.from(schema.metadataCollections)
		.where(eq(schema.metadataCollections.metadataId, target));
	expect(targetMemberships).toHaveLength(2);
	expect(targetMemberships).toContainEqual({ collectionId: onlySource, sortOrder: 3 });
	expect(targetMemberships).toContainEqual({ collectionId: shared, sortOrder: 0 });

	const sourceRow = await client.select({ id: schema.metadata.id }).from(schema.metadata).where(eq(schema.metadata.id, source));
	expect(sourceRow).toEqual([]);
});

test("a merge recomputes the target's rating summary after deleting the source", async () => {
	const client = db.client();
	const target = await insertMovie("Target");
	const source = await insertMovie("Source");
	await client.insert(schema.metadataRatings).values([
		{ metadataId: target, source: "imdb", value: 8, maxValue: 10, votes: 100 },
		{ metadataId: source, source: "imdb", value: 2, maxValue: 10, votes: 10 },
	]);
	await db.sqlite().run("UPDATE metadata SET rating_value = 3 WHERE id = ?", [target]);

	await metadataMergeRepository.merge(target, source, "movie");

	expect(await storedRatingValue(target)).toBe(8);
});

test("a merge moves the source's external id, provider link and provider rating onto the target", async () => {
	const client = db.client();
	const target = await insertMovie("Target");
	const source = await insertMovie("Source");
	const providerId = await insertMovieProvider(client);
	await client.insert(schema.metadataExternalIds).values({ metadataId: source, identifierType: "tmdb", identifier: "42" });
	await client.insert(schema.metadataProviders).values({ metadataId: source, providerId });
	await client.insert(schema.metadataRatings).values({ metadataId: source, source: "rt", value: 91, maxValue: 100, votes: 5 });

	await metadataMergeRepository.merge(target, source, "movie");

	expect(await client.select().from(schema.metadataExternalIds)).toEqual([
		expect.objectContaining({ metadataId: target, identifierType: "tmdb", identifier: "42" }),
	]);
	expect(await client.select().from(schema.metadataProviders)).toEqual([expect.objectContaining({ metadataId: target, providerId })]);
	expect(await client.select().from(schema.metadataRatings)).toEqual([
		expect.objectContaining({ metadataId: target, source: "rt", value: 91 }),
	]);
});

test("a merge keeps the target's external id, provider link and provider rating when the source repeats them", async () => {
	const client = db.client();
	const target = await insertMovie("Target");
	const source = await insertMovie("Source");
	const providerId = await insertMovieProvider(client);
	await client.insert(schema.metadataExternalIds).values([
		{ metadataId: target, identifierType: "tmdb", identifier: "target-id" },
		{ metadataId: source, identifierType: "tmdb", identifier: "source-id" },
	]);
	await client.insert(schema.metadataProviders).values([
		{ metadataId: target, providerId },
		{ metadataId: source, providerId },
	]);
	await client.insert(schema.metadataRatings).values([
		{ metadataId: target, source: "imdb", value: 8, maxValue: 10, votes: 100 },
		{ metadataId: source, source: "imdb", value: 2, maxValue: 10, votes: 10 },
	]);

	await metadataMergeRepository.merge(target, source, "movie");

	expect(await client.select().from(schema.metadataExternalIds)).toEqual([
		expect.objectContaining({ metadataId: target, identifierType: "tmdb", identifier: "target-id" }),
	]);
	expect(await client.select().from(schema.metadataProviders)).toEqual([expect.objectContaining({ metadataId: target, providerId })]);
	const ratings = await client.select().from(schema.metadataRatings);
	expect(ratings).toHaveLength(1);
	expect(ratings[0]).toMatchObject({ metadataId: target, source: "imdb", value: 8 });
	expect(await storedRatingValue(target)).toBe(8);
});

test("a merge moves per-profile stream choices to the target and keeps the target's choice for the same profile", async () => {
	const client = db.client();
	const target = await insertMovie("Target");
	const source = await insertMovie("Source");
	await insertUsers(client, [
		{ id: "user-1", name: "Owner", email: "owner@example.test", emailVerified: true },
		{ id: "user-2", name: "Guest", email: "guest@example.test", emailVerified: true },
	]);
	await insertProfiles(client, [
		{ id: "profile-both", userId: "user-1", name: "Both" },
		{ id: "profile-source", userId: "user-2", name: "Source only" },
	]);
	await client.insert(schema.profileStreamPrefs).values([
		{ profileId: "profile-both", metadataId: target, audioLanguage: "en", subtitleLanguage: "en" },
		{ profileId: "profile-both", metadataId: source, audioLanguage: "pl", subtitleLanguage: "pl" },
		{ profileId: "profile-source", metadataId: source, audioLanguage: "de", subtitleLanguage: null },
	]);

	await metadataMergeRepository.merge(target, source, "movie");

	const prefs = await client
		.select({
			profileId: schema.profileStreamPrefs.profileId,
			metadataId: schema.profileStreamPrefs.metadataId,
			audioLanguage: schema.profileStreamPrefs.audioLanguage,
			subtitleLanguage: schema.profileStreamPrefs.subtitleLanguage,
		})
		.from(schema.profileStreamPrefs);
	expect(prefs.toSorted((left, right) => left.profileId.localeCompare(right.profileId))).toEqual([
		{ profileId: "profile-both", metadataId: target, audioLanguage: "en", subtitleLanguage: "en" },
		{ profileId: "profile-source", metadataId: target, audioLanguage: "de", subtitleLanguage: null },
	]);
});
