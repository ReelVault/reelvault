import { beforeEach, expect, test } from "bun:test";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { playlistSeed } from "../../../tests/helpers/playlists.fixture";
import { insertPlaylistItems, insertPlaylists, selectPlaylistItems } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { type PlaylistItemPosition, playlistItemsRepository } from "./playlist-items.repository";

// Foreign keys are off so the playlist can be seeded without a profile row;
// the (playlist, position) unique index still applies. Items start at lifted
// positions past every target, as after `shiftPositions` in a reorder, so the
// final positions are all free.
const db = useTestDatabase();
const ADDED_AT = new Date("2026-01-01T00:00:00Z");

beforeEach(() => {
	db.sqlite().run("PRAGMA foreign_keys = OFF");
});

async function seedLiftedItems(count: number): Promise<void> {
	await insertPlaylists(db.client(), [playlistSeed("playlist-1", "profile-1", "List", "2026-01-01T00:00:00Z")]);
	await insertPlaylistItems(
		db.client(),
		Array.from({ length: count }, (_, index) => ({
			id: `item-${index}`,
			playlistId: "playlist-1",
			metadataId: `movie-${index}`,
			position: 100000 + index,
			addedAt: ADDED_AT,
		})),
	);
}

/** Stored positions by item id. */
async function positionsById(): Promise<Record<string, number>> {
	return Object.fromEntries((await selectPlaylistItems(db.client())).map((row) => [row.id, row.position]));
}

const rangeEntries = (count: number): PlaylistItemPosition[] =>
	Array.from({ length: count }, (_, index) => ({ id: `item-${index}`, position: index }));

test("writes nothing for an empty entry list", async () => {
	await seedLiftedItems(3);

	await playlistItemsRepository.setPositions([]);

	expect(await positionsById()).toEqual({ "item-0": 100000, "item-1": 100001, "item-2": 100002 });
});

test("writes one entry and leaves the rest unchanged", async () => {
	await seedLiftedItems(3);

	await playlistItemsRepository.setPositions([{ id: "item-0", position: 7 }]);

	expect(await positionsById()).toEqual({ "item-0": 7, "item-1": 100001, "item-2": 100002 });
});

test("keeps the first position for a repeated id", async () => {
	await seedLiftedItems(3);

	await playlistItemsRepository.setPositions([
		{ id: "item-0", position: 10 },
		{ id: "item-1", position: 11 },
		{ id: "item-0", position: 12 },
	]);

	expect(await positionsById()).toEqual({ "item-0": 10, "item-1": 11, "item-2": 100002 });
});

test("writes every entry in a 101-row update", async () => {
	await seedLiftedItems(101);

	await playlistItemsRepository.setPositions(rangeEntries(101));

	const positions = await positionsById();
	expect(positions["item-0"]).toBe(0);
	expect(positions["item-99"]).toBe(99);
	expect(positions["item-100"]).toBe(100);
});

test("keeps the first value for a repeated id past the first 100 entries", async () => {
	await seedLiftedItems(102);

	await playlistItemsRepository.setPositions([...rangeEntries(101), { id: "item-0", position: 5001 }]);

	const positions = await positionsById();
	expect(positions["item-0"]).toBe(0);
	expect(positions["item-100"]).toBe(100);
	expect(positions["item-101"]).toBe(100101);
});

test("lets a repeated id in a later 2000-row block overwrite the earlier position", async () => {
	await seedLiftedItems(2000);

	await playlistItemsRepository.setPositions([...rangeEntries(2000), { id: "item-0", position: 5000 }]);

	const positions = await positionsById();
	expect(positions["item-0"]).toBe(5000);
	expect(positions["item-100"]).toBe(100);
	expect(positions["item-1999"]).toBe(1999);
});

test("applies a 101-row update committed by the caller's transaction", async () => {
	await seedLiftedItems(101);

	await databaseFactory.transaction(async (tx) => {
		await playlistItemsRepository.setPositions(rangeEntries(101), tx);
	});

	const positions = await positionsById();
	expect(positions["item-99"]).toBe(99);
	expect(positions["item-100"]).toBe(100);
});

test("rolls back a 101-row update when the caller's transaction fails", async () => {
	await seedLiftedItems(101);
	const boom = new Error("boom");

	await expect(
		databaseFactory.transaction(async (tx) => {
			await playlistItemsRepository.setPositions(rangeEntries(101), tx);
			throw boom;
		}),
	).rejects.toBe(boom);

	const positions = await positionsById();
	expect(positions["item-0"]).toBe(100000);
	expect(positions["item-100"]).toBe(100100);
});
