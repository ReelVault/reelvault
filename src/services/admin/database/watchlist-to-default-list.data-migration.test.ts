import { beforeEach, expect, test } from "bun:test";

import { and, asc, eq } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";

import { insertMetadata, insertProfiles, insertUsers, insertWatchlist, type TestClient } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import type { DataMigration } from "./data-migration.types";
import { watchlistToDefaultListMigration } from "./watchlist-to-default-list.data-migration";

const db = useTestDatabase();

/** Runs one step the way the runner does: each batch in its own transaction, then verification. */
async function runStep(step: DataMigration): Promise<void> {
	const batchSize = step.batchSize ?? 100;
	for (let batchIndex = 0; ; batchIndex += 1) {
		const result = await databaseFactory.transaction(async (tx) => await step.runBatch(tx, { batchIndex, batchSize }));
		if (!result.hasMore) break;
	}
	await databaseFactory.transaction(async (tx) => await step.verify(tx));
}

async function seedCatalog(client: TestClient): Promise<void> {
	await insertUsers(client, [
		{ id: "user-1", name: "One", email: "one@example.test", emailVerified: true },
		{ id: "user-2", name: "Two", email: "two@example.test", emailVerified: true },
	]);
	await insertProfiles(client, [
		{ id: "p1", userId: "user-1", name: "One" },
		{ id: "p2", userId: "user-2", name: "Two" },
		{ id: "p3", userId: "user-1", name: "Three" },
	]);
	await insertMetadata(client, [
		{ id: "m1", stableKey: "m1", title: "One", type: "movie", releaseDate: "2020-01-01" },
		{ id: "m2", stableKey: "m2", title: "Two", type: "movie", releaseDate: "2020-01-01" },
		{ id: "m3", stableKey: "m3", title: "Three", type: "tv_show", releaseDate: "2020-01-01" },
		{ id: "m0", stableKey: "m0", title: "Zero", type: "movie", releaseDate: "2020-01-01" },
	]);
	await insertWatchlist(client, [
		{
			id: "w1",
			profileId: "p1",
			metadataId: "m2",
			createdAt: new Date("2026-01-02T00:00:00Z"),
			updatedAt: new Date("2026-01-02T00:00:00Z"),
		},
		{
			id: "w2",
			profileId: "p1",
			metadataId: "m1",
			createdAt: new Date("2026-01-01T00:00:00Z"),
			updatedAt: new Date("2026-01-01T00:00:00Z"),
		},
		{
			id: "w3",
			profileId: "p3",
			metadataId: "m3",
			createdAt: new Date("2026-01-03T00:00:00Z"),
			updatedAt: new Date("2026-01-03T00:00:00Z"),
		},
	]);
	// p3 already uses a default list holding m0 ahead of the migration.
	await client
		.insert(schema.playlists)
		.values([{ id: "list-p3", profileId: "p3", kind: "watchlist", name: null, description: null, autoRemoveWatched: false }]);
	await client
		.insert(schema.playlistItems)
		.values({ id: "i0", playlistId: "list-p3", metadataId: "m0", position: 7, addedAt: new Date("2025-12-31T00:00:00Z") });
}

beforeEach(async () => {
	await seedCatalog(db.client());
});

test("copies every watchlist into its profile's default list in save order and leaves the source rows alone", async () => {
	const sourceBefore = await db.client().select().from(schema.watchlist).orderBy(asc(schema.watchlist.id));

	await runStep(watchlistToDefaultListMigration);

	const lists = await db.client().select().from(schema.playlists).orderBy(asc(schema.playlists.profileId));
	expect(lists.map((row) => [row.profileId, row.kind, row.name, row.autoRemoveWatched])).toEqual([
		["p1", "watchlist", null, true],
		["p2", "watchlist", null, true],
		["p3", "watchlist", null, false],
	]);
	const items = await db
		.client()
		.select()
		.from(schema.playlistItems)
		.orderBy(asc(schema.playlistItems.playlistId), asc(schema.playlistItems.position));
	// p3 keeps its existing item and position; the copied title appends after it.
	expect(
		items.filter((row) => row.playlistId === "list-p3").map((row) => [row.metadataId, row.position, row.addedAt.toISOString()]),
	).toEqual([
		["m0", 7, "2025-12-31T00:00:00.000Z"],
		["m3", 8, "2026-01-03T00:00:00.000Z"],
	]);
	const p1List = lists.find((row) => row.profileId === "p1");
	const p1Items = p1List ? items.filter((row) => row.playlistId === p1List.id) : [];
	expect(p1Items.map((row) => [row.metadataId, row.position, row.addedAt.toISOString()])).toEqual([
		["m1", 0, "2026-01-01T00:00:00.000Z"],
		["m2", 1, "2026-01-02T00:00:00.000Z"],
	]);
	expect(await db.client().select().from(schema.watchlist).orderBy(asc(schema.watchlist.id))).toEqual(sourceBefore);
});

test("running the copy again changes nothing", async () => {
	await runStep(watchlistToDefaultListMigration);
	const itemsBefore = await db.client().select().from(schema.playlistItems).orderBy(asc(schema.playlistItems.id));
	const listsBefore = await db.client().select().from(schema.playlists).orderBy(asc(schema.playlists.id));

	await runStep(watchlistToDefaultListMigration);

	expect(await db.client().select().from(schema.playlistItems).orderBy(asc(schema.playlistItems.id))).toEqual(itemsBefore);
	expect(await db.client().select().from(schema.playlists).orderBy(asc(schema.playlists.id))).toEqual(listsBefore);
});

test("verification refuses a copy that is missing a watchlist title", async () => {
	await runStep(watchlistToDefaultListMigration);
	await db.client().delete(schema.playlistItems).where(eq(schema.playlistItems.metadataId, "m1"));

	await expect(databaseFactory.transaction(async (tx) => await watchlistToDefaultListMigration.verify(tx))).rejects.toMatchObject({
		category: "internal",
		code: "database.watchlist_copy_mismatch",
	});
});

test("verification refuses a profile without a default list", async () => {
	await runStep(watchlistToDefaultListMigration);
	await db
		.client()
		.delete(schema.playlists)
		.where(and(eq(schema.playlists.profileId, "p2"), eq(schema.playlists.kind, "watchlist")));

	await expect(databaseFactory.transaction(async (tx) => await watchlistToDefaultListMigration.verify(tx))).rejects.toMatchObject({
		category: "internal",
		code: "database.watchlist_copy_mismatch",
	});
});
