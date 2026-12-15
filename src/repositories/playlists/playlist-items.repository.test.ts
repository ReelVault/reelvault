import { beforeEach, expect, test } from "bun:test";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { playlistSeed } from "../../../tests/helpers/playlists.fixture";
import {
	insertEpisodes,
	insertLibraries,
	insertMediaFiles,
	insertMetadata,
	insertMovies,
	insertPlaylistItems,
	insertPlaylists,
	insertSeasons,
	selectPlaylistItems,
} from "../../../tests/helpers/rows.fixture";
import { countStatements } from "../../../tests/helpers/statement-count.helper";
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

async function seedRatedMovie(id: string, rating: string | null, file: "enabled" | "disabled" | "none"): Promise<void> {
	await insertMetadata(db.client(), { id, stableKey: id, title: id, type: "movie", releaseDate: "2020-01-01", contentRating: rating });
	await insertMovies(db.client(), { id: `mrow-${id}`, stableKey: id, metadataId: id });
	if (file !== "none") {
		await insertMediaFiles(db.client(), {
			id: `mf-${id}`,
			libraryId: "lib-1",
			metadataId: id,
			movieId: `mrow-${id}`,
			filePath: `/movies/${id}.mkv`,
			fileName: `${id}.mkv`,
			isEnabled: file === "enabled",
		});
	}
}

async function seedShow(showId: string, showRating: string | null): Promise<void> {
	await insertMetadata(db.client(), {
		id: showId,
		stableKey: showId,
		title: showId,
		type: "tv_show",
		releaseDate: "2020-01-01",
		contentRating: showRating,
	});
	await insertSeasons(db.client(), { id: `season-${showId}`, stableKey: `${showId}-s1`, metadataId: showId, seasonNumber: 1 });
}

async function seedEpisode(showId: string, episodeId: string, episodeNumber: number, file: "enabled" | "none"): Promise<void> {
	await insertEpisodes(db.client(), { id: episodeId, stableKey: episodeId, seasonId: `season-${showId}`, episodeNumber, title: "Pilot" });
	if (file === "enabled") {
		await insertMediaFiles(db.client(), {
			id: `mf-${episodeId}`,
			libraryId: "lib-1",
			metadataId: showId,
			episodeId,
			filePath: `/tv/${episodeId}.mkv`,
			fileName: `${episodeId}.mkv`,
			isEnabled: true,
		});
	}
}

/** One playlist mixing every visibility kind, in a fixed order. */
async function seedVisiblePagePlaylist(): Promise<void> {
	await insertLibraries(db.client(), [{ id: "lib-1", name: "Movies", type: "movies" }]);
	await insertPlaylists(db.client(), [playlistSeed("playlist-1", "profile-1", "List", "2026-01-01T00:00:00Z")]);
	await seedRatedMovie("meta-g", "G", "enabled");
	await seedRatedMovie("meta-r", "R", "enabled");
	await seedRatedMovie("meta-disabled", "G", "disabled");
	await seedRatedMovie("meta-unrated", null, "none");
	await seedRatedMovie("meta-pgpad", " PG ", "enabled");
	await seedShow("show-r", "R");
	await seedEpisode("show-r", "ep-r", 1, "enabled");
	await seedShow("show-g", "G");
	await seedEpisode("show-g", "ep-g", 1, "enabled");
	await seedEpisode("show-g", "ep-g-nofile", 2, "none");
	await insertPlaylistItems(db.client(), [
		{ id: "item-0", playlistId: "playlist-1", metadataId: "meta-g", position: 0, addedAt: ADDED_AT },
		{ id: "item-1", playlistId: "playlist-1", metadataId: "movie-deleted", position: 1, addedAt: ADDED_AT },
		{ id: "item-2", playlistId: "playlist-1", metadataId: "meta-r", position: 2, addedAt: ADDED_AT },
		{ id: "item-3", playlistId: "playlist-1", metadataId: "ep-r", position: 3, addedAt: ADDED_AT },
		{ id: "item-4", playlistId: "playlist-1", metadataId: "ep-g", position: 4, addedAt: ADDED_AT },
		{ id: "item-5", playlistId: "playlist-1", metadataId: "meta-disabled", position: 5, addedAt: ADDED_AT },
		{ id: "item-6", playlistId: "playlist-1", metadataId: "meta-unrated", position: 6, addedAt: ADDED_AT },
		{ id: "item-7", playlistId: "playlist-1", metadataId: "meta-pgpad", position: 7, addedAt: ADDED_AT },
		{ id: "item-8", playlistId: "playlist-1", metadataId: "ep-g-nofile", position: 8, addedAt: ADDED_AT },
	]);
}

const UP_TO_PG = { allowedRatings: ["G", "PG"], includeUnrated: false };

test("returns the visible items with playable flags and counts the hidden ones under a rating policy", async () => {
	await seedVisiblePagePlaylist();

	const page = await playlistItemsRepository.findVisiblePage("playlist-1", UP_TO_PG, { offset: 0, limit: 100 });

	expect(page.total).toBe(6);
	expect(page.hiddenCount).toBe(3);
	expect(page.items.map((entry) => [entry.item.metadataId, entry.playable])).toEqual([
		["meta-g", true],
		["movie-deleted", false],
		["ep-g", true],
		["meta-disabled", false],
		["meta-pgpad", true],
		["ep-g-nofile", false],
	]);
});

test("pages the visible items only and keeps both counts on a page past the end", async () => {
	await seedVisiblePagePlaylist();

	const page = await playlistItemsRepository.findVisiblePage("playlist-1", UP_TO_PG, { offset: 4, limit: 2 });
	const pastEnd = await playlistItemsRepository.findVisiblePage("playlist-1", UP_TO_PG, { offset: 60, limit: 2 });

	expect(page.items.map((entry) => entry.item.metadataId)).toEqual(["meta-pgpad", "ep-g-nofile"]);
	expect(page.total).toBe(6);
	expect(page.hiddenCount).toBe(3);
	expect(pastEnd.items).toEqual([]);
	expect(pastEnd.total).toBe(6);
	expect(pastEnd.hiddenCount).toBe(3);
});

test("keeps unrated titles visible when the policy includes them and hides nothing without a policy", async () => {
	await seedVisiblePagePlaylist();

	const unratedKept = await playlistItemsRepository.findVisiblePage(
		"playlist-1",
		{ allowedRatings: ["G", "PG"], includeUnrated: true },
		{ offset: 0, limit: 100 },
	);
	const unrestricted = await playlistItemsRepository.findVisiblePage("playlist-1", undefined, { offset: 0, limit: 100 });

	expect(unratedKept.total).toBe(7);
	expect(unratedKept.hiddenCount).toBe(2);
	expect(unrestricted.total).toBe(9);
	expect(unrestricted.hiddenCount).toBe(0);
	expect(unrestricted.items.map((entry) => [entry.item.metadataId, entry.playable])).toEqual([
		["meta-g", true],
		["movie-deleted", false],
		["meta-r", true],
		["ep-r", true],
		["ep-g", true],
		["meta-disabled", false],
		["meta-unrated", false],
		["meta-pgpad", true],
		["ep-g-nofile", false],
	]);
});

test("a default items page runs one type-agnostic count aggregate", async () => {
	await seedVisiblePagePlaylist();

	const { result: page, statements } = await countStatements(db.sqlite(), () =>
		playlistItemsRepository.findVisiblePage("playlist-1", UP_TO_PG, { offset: 0, limit: 100 }),
	);

	// Hidden/visible totals, one filtered count aggregate and the page rows.
	expect(statements).toHaveLength(3);
	expect(page.total).toBe(6);
	expect(page.counts).toEqual({ movie: 3, tv_show: 2 });
});

test("a type-filtered items page keeps the type-filtered total and the type-agnostic counts", async () => {
	await seedVisiblePagePlaylist();

	const { result: page, statements } = await countStatements(db.sqlite(), () =>
		playlistItemsRepository.findVisiblePage("playlist-1", UP_TO_PG, { offset: 0, limit: 100, filters: { type: "movie" } }),
	);

	expect(statements).toHaveLength(4);
	expect(page.total).toBe(3);
	expect(page.counts).toEqual({ movie: 3, tv_show: 2 });
	expect(page.items.map((entry) => entry.item.metadataId)).toEqual(["meta-g", "meta-disabled", "meta-pgpad"]);
});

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
