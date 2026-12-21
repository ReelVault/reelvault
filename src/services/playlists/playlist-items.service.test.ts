// awaits: sequential-file — the profiles, titles and playlist items are written before each request
import { afterEach, beforeEach, expect, test } from "bun:test";

import { unitOfWorkRepository } from "@/repositories/shared/unit-of-work.repository";

import { clearPolicyState, insertPolicyProfiles, setContentRating } from "../../../tests/helpers/kids-policy.fixture";
import { insertSeriesEpisode } from "../../../tests/helpers/media.fixture";
import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import { playlistSeed } from "../../../tests/helpers/playlists.fixture";
import {
	insertMetadata,
	insertPlaylistItems,
	insertPlaylists,
	selectPlaylistItems,
	type TestClient,
} from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { playlistItemsService } from "./playlist-items.service";

const db = useTestDatabase();
const ADDED_AT = new Date("2026-01-01T00:00:00Z");

/** The kids playlist: a visible G title, a hidden R title, and a title the catalog no longer has. */
async function seedKidsItems(client: TestClient): Promise<void> {
	await insertPlaylistItems(client, [
		{ id: "item-g", playlistId: "playlist-kids", metadataId: "movie-g", position: 0, addedAt: ADDED_AT },
		{ id: "item-r", playlistId: "playlist-kids", metadataId: "movie-r", position: 1, addedAt: ADDED_AT },
		{ id: "item-gone", playlistId: "playlist-kids", metadataId: "movie-deleted", position: 2, addedAt: ADDED_AT },
	]);
}

/** Stored positions of the playlist's items, keyed by item id. */
async function storedPositions(client: TestClient): Promise<Record<string, number>> {
	return Object.fromEntries((await selectPlaylistItems(client)).map((row) => [row.id, row.position]));
}

beforeEach(async () => {
	await insertPolicyProfiles(db.client());
	await setContentRating(db.client(), "movie-g", "G");
	await setContentRating(db.client(), "movie-r", "R");
	await insertMetadata(db.client(), {
		id: "movie-nofile",
		stableKey: "movie-nofile",
		title: "No file",
		type: "movie",
		releaseDate: "2020-01-01",
		contentRating: "PG",
	});
	await insertPlaylists(db.client(), [
		playlistSeed("playlist-adult", "profile-adult", "Adult", "2026-01-01T00:00:00Z"),
		playlistSeed("playlist-kids", "profile-kids", "Kids", "2026-01-01T00:00:00Z"),
	]);
});

afterEach(clearPolicyState);

test("adds a playable movie to the end of the playlist", async () => {
	const item = await playlistItemsService.add("profile-adult", "playlist-adult", { metadataId: "movie-g" });

	expect(item).toMatchObject({ metadataId: "movie-g", position: 0, status: "playable" });
});

test("adds a title with no enabled file as unavailable", async () => {
	const item = await playlistItemsService.add("profile-adult", "playlist-adult", { metadataId: "movie-nofile" });

	expect(item).toMatchObject({ metadataId: "movie-nofile", position: 0, status: "unavailable" });
});

test("adds an episode by its episode id as playable", async () => {
	const { episodeId } = await insertSeriesEpisode(db.client(), "en");

	const item = await playlistItemsService.add("profile-adult", "playlist-adult", { metadataId: episodeId });

	expect(item).toMatchObject({ metadataId: episodeId, status: "playable" });
});

test("refuses a second add of a title the playlist already holds, keeping one item", async () => {
	await playlistItemsService.add("profile-adult", "playlist-adult", { metadataId: "movie-g" });

	await expect(playlistItemsService.add("profile-adult", "playlist-adult", { metadataId: "movie-g" })).rejects.toMatchObject({
		category: "conflict",
		code: "playlists.item_duplicate",
	});
	expect((await selectPlaylistItems(db.client())).map((row) => row.metadataId)).toEqual(["movie-g"]);
});

test("allows the same title in two different playlists", async () => {
	await playlistItemsService.add("profile-adult", "playlist-adult", { metadataId: "movie-g" });

	await expect(playlistItemsService.add("profile-kids", "playlist-kids", { metadataId: "movie-g" })).resolves.toMatchObject({
		metadataId: "movie-g",
	});
});

test("refuses a title the catalog does not have", async () => {
	await expect(playlistItemsService.add("profile-adult", "playlist-adult", { metadataId: "movie-missing" })).rejects.toMatchObject({
		category: "not_found",
		code: "playlists.title_not_found",
	});
	expect(await selectPlaylistItems(db.client())).toEqual([]);
});

test("refuses a series", async () => {
	await insertSeriesEpisode(db.client(), "en");

	await expect(playlistItemsService.add("profile-adult", "playlist-adult", { metadataId: "show-1" })).rejects.toMatchObject({
		category: "not_found",
		code: "playlists.title_not_found",
	});
});

test("refuses a title the profile's rating ceiling hides", async () => {
	await expect(playlistItemsService.add("profile-kids", "playlist-kids", { metadataId: "movie-r" })).rejects.toMatchObject({
		category: "not_found",
		code: "playlists.title_not_found",
	});
});

test("refuses to add a title hidden right before the write transaction starts and stores nothing", async () => {
	const originalRun = unitOfWorkRepository.run;
	const stub = stubMethod(
		unitOfWorkRepository,
		"run",
		async (work: Parameters<typeof unitOfWorkRepository.run>[0], options?: Parameters<typeof unitOfWorkRepository.run>[1]) => {
			db.sqlite().run("UPDATE metadata SET content_rating = ? WHERE id = ?", ["R", "movie-g"]);

			return await originalRun(work, options);
		},
	);
	try {
		await expect(playlistItemsService.add("profile-kids", "playlist-kids", { metadataId: "movie-g" })).rejects.toMatchObject({
			category: "not_found",
			code: "playlists.title_not_found",
		});
	} finally {
		stub.restore();
	}

	expect(await selectPlaylistItems(db.client())).toEqual([]);
});

test("refuses to add to a playlist deleted right before the write transaction starts and stores nothing", async () => {
	const originalRun = unitOfWorkRepository.run;
	const stub = stubMethod(
		unitOfWorkRepository,
		"run",
		async (work: Parameters<typeof unitOfWorkRepository.run>[0], options?: Parameters<typeof unitOfWorkRepository.run>[1]) => {
			db.sqlite().run("DELETE FROM playlists WHERE id = ?", ["playlist-adult"]);

			return await originalRun(work, options);
		},
	);
	try {
		await expect(playlistItemsService.add("profile-adult", "playlist-adult", { metadataId: "movie-g" })).rejects.toMatchObject({
			category: "not_found",
			code: "playlists.not_found",
		});
	} finally {
		stub.restore();
	}

	expect(await selectPlaylistItems(db.client())).toEqual([]);
});

test("refuses to add to a playlist another profile owns, reporting it as missing", async () => {
	await expect(playlistItemsService.add("profile-kids", "playlist-adult", { metadataId: "movie-g" })).rejects.toMatchObject({
		category: "not_found",
		code: "playlists.not_found",
	});
});

test("refuses an item beyond five hundred in one playlist", async () => {
	await insertPlaylistItems(
		db.client(),
		Array.from({ length: 500 }, (_, index) => ({
			id: `item-${index}`,
			playlistId: "playlist-adult",
			metadataId: `movie-filler-${index}`,
			position: index,
			addedAt: ADDED_AT,
		})),
	);

	await expect(playlistItemsService.add("profile-adult", "playlist-adult", { metadataId: "movie-g" })).rejects.toMatchObject({
		category: "conflict",
		code: "playlists.item_limit_reached",
	});
	expect(await selectPlaylistItems(db.client())).toHaveLength(500);
});

test("lists the visible items in playlist order and counts the hidden ones", async () => {
	await seedKidsItems(db.client());

	const page = await playlistItemsService.list("profile-kids", "playlist-kids", {});

	expect(page).toMatchObject({
		total: 2,
		hiddenCount: 1,
		data: [
			{ id: "item-g", metadataId: "movie-g", position: 0, status: "playable" },
			{ id: "item-gone", metadataId: "movie-deleted", position: 2, status: "unavailable" },
		],
	});
});

test("pages the visible items and keeps the hidden count on every page", async () => {
	await seedKidsItems(db.client());

	const page = await playlistItemsService.list("profile-kids", "playlist-kids", { page: 2, limit: 1 });

	expect(page).toMatchObject({ total: 2, hiddenCount: 1, hasMore: false, data: [{ id: "item-gone" }] });
});

test("an unrestricted profile lists every item of its playlist, with none hidden", async () => {
	await insertPlaylistItems(db.client(), [
		{ id: "item-g", playlistId: "playlist-adult", metadataId: "movie-g", position: 0, addedAt: ADDED_AT },
		{ id: "item-r", playlistId: "playlist-adult", metadataId: "movie-r", position: 1, addedAt: ADDED_AT },
	]);

	const page = await playlistItemsService.list("profile-adult", "playlist-adult", {});

	expect(page).toMatchObject({ total: 2, hiddenCount: 0, data: [{ metadataId: "movie-g" }, { metadataId: "movie-r" }] });
});

test("lists a title whose stored rating pads the allowed value and hides a whitespace-only rating for kids", async () => {
	await setContentRating(db.client(), "movie-padded", " PG ");
	await setContentRating(db.client(), "movie-ws", "  ");
	await insertPlaylistItems(db.client(), [
		{ id: "item-padded", playlistId: "playlist-kids", metadataId: "movie-padded", position: 0, addedAt: ADDED_AT },
		{ id: "item-ws", playlistId: "playlist-kids", metadataId: "movie-ws", position: 1, addedAt: ADDED_AT },
		{ id: "item-g", playlistId: "playlist-kids", metadataId: "movie-g", position: 2, addedAt: ADDED_AT },
	]);

	const page = await playlistItemsService.list("profile-kids", "playlist-kids", {});

	expect(page).toMatchObject({
		total: 2,
		hiddenCount: 1,
		data: [
			{ id: "item-padded", status: "playable" },
			{ id: "item-g", status: "playable" },
		],
	});
});

test("hides an episode whose show carries no rating the kids ceiling keeps out, and lists it playable for an unrestricted profile", async () => {
	const { episodeId } = await insertSeriesEpisode(db.client(), "en");
	await insertPlaylistItems(db.client(), [
		{ id: "item-ep-kids", playlistId: "playlist-kids", metadataId: episodeId, position: 0, addedAt: ADDED_AT },
		{ id: "item-ep-adult", playlistId: "playlist-adult", metadataId: episodeId, position: 0, addedAt: ADDED_AT },
	]);

	const kidsPage = await playlistItemsService.list("profile-kids", "playlist-kids", {});
	const adultPage = await playlistItemsService.list("profile-adult", "playlist-adult", {});

	expect(kidsPage).toMatchObject({ total: 0, hiddenCount: 1, data: [] });
	expect(adultPage).toMatchObject({ total: 1, hiddenCount: 0, data: [{ id: "item-ep-adult", status: "playable" }] });
});

test("a page past the visible end is empty and keeps both counts", async () => {
	await seedKidsItems(db.client());

	const page = await playlistItemsService.list("profile-kids", "playlist-kids", { page: 99, limit: 10 });

	expect(page).toMatchObject({ total: 2, hiddenCount: 1, hasMore: false, data: [] });
});

test("a reorder saves the new order and hidden items keep their positions", async () => {
	await seedKidsItems(db.client());

	expect(await playlistItemsService.reorder("profile-kids", "playlist-kids", { itemIds: ["item-gone", "item-g"] })).toEqual({
		success: true,
	});
	expect(await storedPositions(db.client())).toEqual({ "item-g": 2, "item-gone": 0, "item-r": 1 });
});

test("a reorder that leaves out a visible item is refused and changes nothing", async () => {
	await seedKidsItems(db.client());

	await expect(playlistItemsService.reorder("profile-kids", "playlist-kids", { itemIds: ["item-g"] })).rejects.toMatchObject({
		category: "validation",
		code: "playlists.reorder_mismatch",
	});
	expect(await storedPositions(db.client())).toEqual({ "item-g": 0, "item-r": 1, "item-gone": 2 });
});

test("removing a hidden item reads as missing and keeps it", async () => {
	await seedKidsItems(db.client());

	await expect(playlistItemsService.remove("profile-kids", "playlist-kids", "item-r")).rejects.toMatchObject({
		category: "not_found",
		code: "playlists.item_not_found",
	});
	expect(Object.keys(await storedPositions(db.client())).toSorted()).toEqual(["item-g", "item-gone", "item-r"]);
});

test("removing a visible item removes only that item", async () => {
	await seedKidsItems(db.client());

	expect(await playlistItemsService.remove("profile-kids", "playlist-kids", "item-g")).toEqual({ success: true });
	expect(Object.keys(await storedPositions(db.client())).toSorted()).toEqual(["item-gone", "item-r"]);
});
