// awaits: sequential-file — the users, profiles and playlists are written before each request
import { beforeEach, expect, test } from "bun:test";

import { insertPolicyProfiles } from "../../../tests/helpers/kids-policy.fixture";
import { playlistSeed } from "../../../tests/helpers/playlists.fixture";
import {
	insertMetadata,
	insertPlaylistItems,
	insertPlaylists,
	selectMetadata,
	selectPlaylistItems,
	selectPlaylists,
} from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { playlistsService } from "./playlists.service";

const db = useTestDatabase();

beforeEach(async () => {
	await insertPolicyProfiles(db.client());
});

test("creates a playlist with its name trimmed and with no items", async () => {
	const created = await playlistsService.create("profile-adult", { name: "  Weekend  " });

	expect(created).toMatchObject({ name: "Weekend", description: null, itemCount: 0 });
	expect((await selectPlaylists(db.client())).map((row) => row.name)).toEqual(["Weekend"]);
});

test("lists the profile's playlists oldest first with their item counts", async () => {
	await insertPlaylists(db.client(), [
		playlistSeed("playlist-2", "profile-adult", "Second", "2026-01-02T00:00:00Z"),
		playlistSeed("playlist-1", "profile-adult", "First", "2026-01-01T00:00:00Z"),
		playlistSeed("playlist-other", "profile-capped", "Elsewhere", "2026-01-01T00:00:00Z"),
	]);
	await insertPlaylistItems(db.client(), [
		{ id: "item-1", playlistId: "playlist-2", metadataId: "movie-a", position: 0, addedAt: new Date("2026-01-02T00:00:00Z") },
		{ id: "item-2", playlistId: "playlist-2", metadataId: "movie-b", position: 1, addedAt: new Date("2026-01-02T00:00:00Z") },
	]);

	const page = await playlistsService.list("profile-adult", {});

	expect(page).toMatchObject({
		total: 2,
		data: [
			{ id: "playlist-1", name: "First", itemCount: 0 },
			{ id: "playlist-2", name: "Second", itemCount: 2 },
		],
	});
});

test("pages the playlists and reports whether more follow", async () => {
	await insertPlaylists(db.client(), [
		playlistSeed("playlist-1", "profile-adult", "First", "2026-01-01T00:00:00Z"),
		playlistSeed("playlist-2", "profile-adult", "Second", "2026-01-02T00:00:00Z"),
	]);

	const page = await playlistsService.list("profile-adult", { limit: 1 });

	expect(page).toMatchObject({ total: 2, totalPages: 2, hasMore: true, data: [{ id: "playlist-1" }] });
});

test("refuses a name that is blank once trimmed", async () => {
	await expect(playlistsService.create("profile-adult", { name: "   " })).rejects.toMatchObject({
		category: "validation",
		code: "playlists.name_invalid",
	});
	expect(await selectPlaylists(db.client())).toEqual([]);
});

test("refuses a playlist beyond one hundred for one profile", async () => {
	await insertPlaylists(
		db.client(),
		Array.from({ length: 100 }, (_, index) => playlistSeed(`playlist-${index}`, "profile-adult", `List ${index}`, "2026-01-01T00:00:00Z")),
	);

	await expect(playlistsService.create("profile-adult", { name: "One too many" })).rejects.toMatchObject({
		category: "conflict",
		code: "playlists.limit_reached",
	});
	expect(await selectPlaylists(db.client())).toHaveLength(100);
});

test("renames a playlist of the profile", async () => {
	await insertPlaylists(db.client(), playlistSeed("playlist-1", "profile-adult", "Weekend", "2026-01-01T00:00:00Z"));

	const renamed = await playlistsService.rename("profile-adult", "playlist-1", { name: "Renamed" });

	expect(renamed).toMatchObject({ id: "playlist-1", name: "Renamed" });
});

test("a playlist another profile owns reads as missing when renamed, and keeps its name", async () => {
	await insertPlaylists(db.client(), playlistSeed("playlist-1", "profile-adult", "Weekend", "2026-01-01T00:00:00Z"));

	await expect(playlistsService.rename("profile-capped", "playlist-1", { name: "Taken" })).rejects.toMatchObject({
		category: "not_found",
		code: "playlists.not_found",
	});
	expect((await selectPlaylists(db.client())).map((row) => row.name)).toEqual(["Weekend"]);
});

test("a playlist another profile owns reads as missing when deleted, and stays", async () => {
	await insertPlaylists(db.client(), playlistSeed("playlist-1", "profile-adult", "Weekend", "2026-01-01T00:00:00Z"));

	await expect(playlistsService.remove("profile-capped", "playlist-1")).rejects.toMatchObject({
		category: "not_found",
		code: "playlists.not_found",
	});
	expect(await selectPlaylists(db.client())).toHaveLength(1);
});

test("deleting a playlist removes its items and leaves their titles in the library", async () => {
	await insertMetadata(db.client(), { id: "movie-g", stableKey: "movie-g", title: "G", type: "movie", releaseDate: "2020-01-01" });
	await insertPlaylists(db.client(), playlistSeed("playlist-1", "profile-adult", "Weekend", "2026-01-01T00:00:00Z"));
	await insertPlaylistItems(db.client(), {
		id: "item-1",
		playlistId: "playlist-1",
		metadataId: "movie-g",
		position: 0,
		addedAt: new Date("2026-01-01T00:00:00Z"),
	});

	expect(await playlistsService.remove("profile-adult", "playlist-1")).toEqual({ success: true });
	expect(await selectPlaylistItems(db.client())).toEqual([]);
	expect((await selectMetadata(db.client())).map((row) => row.id)).toEqual(["movie-g"]);
});
