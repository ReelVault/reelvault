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

/**
 * One playlist holding every title shape the page counts judge: movies of each
 * rating, a dangling id, a series row, valid episodes, an episode whose season
 * points at a movie row, episodes whose season or show is gone, and episodes
 * whose id is also a movie or series metadata row. Type counts follow the title
 * behind the item: a valid episode counts under its show's type and every other
 * item under its own metadata row's type, so a broken episode with a movie row
 * counts as a movie, one with a series row as a tv_show, and one with no row at
 * all as neither. Visibility follows the same title: the show's rating for a
 * valid episode, the movie row's rating for a movie-counted broken episode, and
 * never hidden when no such row exists.
 */
async function seedEdgePlaylist(): Promise<void> {
	await insertLibraries(db.client(), [{ id: "lib-1", name: "Movies", type: "movies" }]);
	await insertPlaylists(db.client(), [playlistSeed("playlist-1", "profile-1", "List", "2026-01-01T00:00:00Z")]);
	await seedRatedMovie("meta-g", "G", "enabled");
	await seedRatedMovie("meta-r", "R", "enabled");
	await seedRatedMovie("meta-null", null, "none");
	await seedRatedMovie("meta-pgpad", " PG ", "enabled");
	await insertMetadata(db.client(), [
		{ id: "series-1", stableKey: "series-1", title: "series-1", type: "tv_show", releaseDate: "2020-01-01", contentRating: "G" },
		{
			id: "meta-movieshow",
			stableKey: "meta-movieshow",
			title: "meta-movieshow",
			type: "movie",
			releaseDate: "2020-01-01",
			contentRating: "G",
		},
		{
			id: "ep-broken-meta-tv",
			stableKey: "ep-broken-meta-tv",
			title: "ep-broken-meta-tv",
			type: "tv_show",
			releaseDate: "2020-01-01",
			contentRating: "R",
		},
		{
			id: "ep-broken-meta-movie",
			stableKey: "ep-broken-meta-movie",
			title: "ep-broken-meta-movie",
			type: "movie",
			releaseDate: "2020-01-01",
			contentRating: "R",
		},
	]);
	await insertMovies(db.client(), [
		{ id: "mrow-meta-movieshow", stableKey: "meta-movieshow", metadataId: "meta-movieshow" },
		{ id: "mrow-ep-broken-meta-movie", stableKey: "ep-broken-meta-movie", metadataId: "ep-broken-meta-movie" },
	]);
	await seedShow("show-g", "G");
	await seedEpisode("show-g", "ep-g", 1, "enabled");
	await seedEpisode("show-g", "ep-g-nofile", 2, "none");
	await seedShow("show-r", "R");
	await seedEpisode("show-r", "ep-r", 1, "enabled");
	await seedShow("show-null", null);
	await seedEpisode("show-null", "ep-nullshow", 1, "enabled");
	await insertSeasons(db.client(), [
		{ id: "season-movieshow", stableKey: "season-movieshow", metadataId: "meta-movieshow", seasonNumber: 1 },
		{ id: "season-broken-show", stableKey: "season-broken-show", metadataId: "show-missing", seasonNumber: 1 },
	]);
	await insertEpisodes(db.client(), [
		{ id: "ep-movieshow", stableKey: "ep-movieshow", seasonId: "season-movieshow", episodeNumber: 1, title: "MovieShowEp" },
		{ id: "ep-broken-season", stableKey: "ep-broken-season", seasonId: "season-missing", episodeNumber: 1, title: "BrokenSeason" },
		{ id: "ep-broken-show", stableKey: "ep-broken-show", seasonId: "season-broken-show", episodeNumber: 1, title: "BrokenShow" },
		{ id: "ep-broken-meta-tv", stableKey: "ep-broken-meta-tv", seasonId: "season-missing", episodeNumber: 2, title: "BrokenMetaTv" },
		{
			id: "ep-broken-meta-movie",
			stableKey: "ep-broken-meta-movie",
			seasonId: "season-missing",
			episodeNumber: 3,
			title: "BrokenMetaMovie",
		},
	]);
	await insertMediaFiles(db.client(), [
		{
			id: "mf-ep-movieshow",
			libraryId: "lib-1",
			metadataId: "meta-movieshow",
			episodeId: "ep-movieshow",
			filePath: "/tv/ep-movieshow.mkv",
			fileName: "ep-movieshow.mkv",
			isEnabled: true,
		},
		{
			id: "mf-ep-broken-meta-movie",
			libraryId: "lib-1",
			metadataId: "ep-broken-meta-movie",
			movieId: "mrow-ep-broken-meta-movie",
			filePath: "/movies/ep-broken-meta-movie.mkv",
			fileName: "ep-broken-meta-movie.mkv",
			isEnabled: true,
		},
	]);
	const order = [
		"meta-g",
		"meta-r",
		"meta-null",
		"meta-pgpad",
		"dangling-1",
		"series-1",
		"ep-g",
		"ep-r",
		"ep-nullshow",
		"ep-movieshow",
		"ep-broken-season",
		"ep-broken-show",
		"ep-broken-meta-tv",
		"ep-broken-meta-movie",
		"ep-g-nofile",
	];
	await insertPlaylistItems(
		db.client(),
		order.map((metadataId, index) => ({ id: `edge-${index}`, playlistId: "playlist-1", metadataId, position: index, addedAt: ADDED_AT })),
	);
}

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

test("orders a page by save time when asked and keeps the id tie-break in the same direction", async () => {
	const savedAt = (seconds: number): Date => new Date(ADDED_AT.getTime() + seconds * 1000);
	await insertPlaylistItems(db.client(), [
		{ id: "item-a", playlistId: "playlist-1", metadataId: "movie-a", position: 3, addedAt: savedAt(30) },
		{ id: "item-b", playlistId: "playlist-1", metadataId: "movie-b", position: 2, addedAt: savedAt(10) },
		{ id: "item-c", playlistId: "playlist-1", metadataId: "movie-c", position: 1, addedAt: savedAt(30) },
		{ id: "item-d", playlistId: "playlist-1", metadataId: "movie-d", position: 0, addedAt: savedAt(20) },
	]);

	const newestFirst = await playlistItemsRepository.findVisiblePage("playlist-1", undefined, {
		offset: 0,
		limit: 2,
		sortBy: "addedAt",
		sortOrder: "desc",
	});
	const nextPage = await playlistItemsRepository.findVisiblePage("playlist-1", undefined, {
		offset: 2,
		limit: 2,
		sortBy: "addedAt",
		sortOrder: "desc",
	});
	const byPosition = await playlistItemsRepository.findVisiblePage("playlist-1", undefined, { offset: 0, limit: 4 });

	// Items a and c share a save second: the larger id leads, matching the 1.6 client's comparator.
	expect(newestFirst.items.map((entry) => entry.item.id)).toEqual(["item-c", "item-a"]);
	expect(nextPage.items.map((entry) => entry.item.id)).toEqual(["item-d", "item-b"]);
	expect(byPosition.items.map((entry) => entry.item.id)).toEqual(["item-d", "item-c", "item-b", "item-a"]);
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

test("a default items page runs one count aggregate", async () => {
	await seedVisiblePagePlaylist();

	const { result: page, statements } = await countStatements(db.sqlite(), () =>
		playlistItemsRepository.findVisiblePage("playlist-1", UP_TO_PG, { offset: 0, limit: 100 }),
	);

	// Visible/hidden totals and per-type counts in one aggregate, plus the page rows.
	expect(statements).toHaveLength(2);
	expect(page.total).toBe(6);
	expect(page.counts).toEqual({ movie: 3, tv_show: 2 });
});

test("a type-filtered items page keeps the type-filtered total and the type-agnostic counts", async () => {
	await seedVisiblePagePlaylist();

	const { result: page, statements } = await countStatements(db.sqlite(), () =>
		playlistItemsRepository.findVisiblePage("playlist-1", UP_TO_PG, { offset: 0, limit: 100, filters: { type: "movie" } }),
	);

	// Visible/hidden totals (its per-type counts are the type-agnostic counts),
	// the type-filtered total and the page rows.
	expect(statements).toHaveLength(3);
	expect(page.total).toBe(3);
	expect(page.counts).toEqual({ movie: 3, tv_show: 2 });
	expect(page.items.map((entry) => entry.item.metadataId)).toEqual(["meta-g", "meta-disabled", "meta-pgpad"]);
});

test("counts every edge title shape by type without a rating policy", async () => {
	await seedEdgePlaylist();

	const page = await playlistItemsRepository.findVisiblePage("playlist-1", undefined, { offset: 0, limit: 100 });

	expect(page.total).toBe(15);
	expect(page.hiddenCount).toBe(0);
	expect(page.counts).toEqual({ movie: 6, tv_show: 6 });
	expect(page.items.map((entry) => [entry.item.metadataId, entry.playable])).toEqual([
		["meta-g", true],
		["meta-r", true],
		["meta-null", false],
		["meta-pgpad", true],
		["dangling-1", false],
		["series-1", false],
		["ep-g", true],
		["ep-r", true],
		["ep-nullshow", true],
		["ep-movieshow", true],
		["ep-broken-season", false],
		["ep-broken-show", false],
		["ep-broken-meta-tv", false],
		["ep-broken-meta-movie", true],
		["ep-g-nofile", false],
	]);
});

test("counts every edge title shape under a kids ceiling with and without unrated titles", async () => {
	await seedEdgePlaylist();

	const kids = await playlistItemsRepository.findVisiblePage("playlist-1", UP_TO_PG, { offset: 0, limit: 100 });
	const unratedKept = await playlistItemsRepository.findVisiblePage(
		"playlist-1",
		{ allowedRatings: ["G", "PG"], includeUnrated: true },
		{ offset: 0, limit: 100 },
	);

	expect(kids.total).toBe(10);
	expect(kids.hiddenCount).toBe(5);
	expect(kids.counts).toEqual({ movie: 3, tv_show: 4 });
	expect(kids.items.map((entry) => entry.item.metadataId)).toEqual([
		"meta-g",
		"meta-pgpad",
		"dangling-1",
		"series-1",
		"ep-g",
		"ep-movieshow",
		"ep-broken-season",
		"ep-broken-show",
		"ep-broken-meta-tv",
		"ep-g-nofile",
	]);
	expect(unratedKept.total).toBe(12);
	expect(unratedKept.hiddenCount).toBe(3);
	expect(unratedKept.counts).toEqual({ movie: 4, tv_show: 5 });
});

test("counts an empty playlist as zero with and without a type filter", async () => {
	await insertPlaylists(db.client(), [playlistSeed("playlist-1", "profile-1", "List", "2026-01-01T00:00:00Z")]);

	const { result: page, statements } = await countStatements(db.sqlite(), () =>
		playlistItemsRepository.findVisiblePage("playlist-1", UP_TO_PG, { offset: 0, limit: 100 }),
	);
	const { result: typed, statements: typedStatements } = await countStatements(db.sqlite(), () =>
		playlistItemsRepository.findVisiblePage("playlist-1", UP_TO_PG, {
			offset: 0,
			limit: 100,
			filters: { type: "tv_show" },
		}),
	);

	// The totals aggregate and the page rows; the typed page adds its type-filtered total.
	expect(statements).toHaveLength(2);
	expect(typedStatements).toHaveLength(3);
	expect(page.total).toBe(0);
	expect(page.hiddenCount).toBe(0);
	expect(page.counts).toEqual({ movie: 0, tv_show: 0 });
	expect(page.items).toEqual([]);
	expect(typed.total).toBe(0);
	expect(typed.hiddenCount).toBe(0);
	expect(typed.counts).toEqual({ movie: 0, tv_show: 0 });
	expect(typed.items).toEqual([]);
});

test("a year-filtered items page keeps the filtered counts while the hidden count stays unfiltered", async () => {
	await seedVisiblePagePlaylist();

	const { result: page, statements } = await countStatements(db.sqlite(), () =>
		playlistItemsRepository.findVisiblePage("playlist-1", UP_TO_PG, {
			offset: 0,
			limit: 100,
			filters: { yearFrom: 2020, yearTo: 2020 },
		}),
	);

	// Visible/hidden totals, the year-filtered counts and the page rows.
	expect(statements).toHaveLength(3);
	expect(page.total).toBe(3);
	expect(page.hiddenCount).toBe(3);
	expect(page.counts).toEqual({ movie: 3, tv_show: 0 });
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
