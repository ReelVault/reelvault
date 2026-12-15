// awaits: sequential-file — the profiles and titles are written before each call
import { afterEach, beforeEach, expect, test } from "bun:test";
import { unitOfWorkRepository } from "@/repositories/shared/unit-of-work.repository";
import { clearPolicyState, insertPolicyProfiles, setContentRating } from "../../../tests/helpers/kids-policy.fixture";
import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import {
	insertMetadata,
	insertPlaylistItems,
	insertPlaylists,
	selectPlaylistItems,
	selectPlaylists,
} from "../../../tests/helpers/rows.fixture";
import { countStatements } from "../../../tests/helpers/statement-count.helper";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { defaultListService } from "./default-list.service";
import { playlistsService } from "./playlists.service";

const db = useTestDatabase();
const ADDED_AT = new Date("2026-01-01T00:00:00Z");

beforeEach(async () => {
	await insertPolicyProfiles(db.client());
	await setContentRating(db.client(), "movie-g", "G");
	await setContentRating(db.client(), "movie-r", "R");
	await insertMetadata(db.client(), { id: "show-1", stableKey: "show-1", title: "Show", type: "tv_show", releaseDate: "2021-01-01" });
});

afterEach(clearPolicyState);

test("creates the default list on first read and keeps returning the same list", async () => {
	const first = await defaultListService.get("profile-adult");
	const second = await defaultListService.get("profile-adult");

	expect(first).toEqual({
		id: first.id,
		name: null,
		kind: "watchlist",
		description: null,
		itemCount: 0,
		autoRemoveWatched: true,
		createdAt: first.createdAt,
		updatedAt: first.updatedAt,
	});
	expect(second.id).toBe(first.id);
	const rows = (await selectPlaylists(db.client())).filter((row) => row.profileId === "profile-adult" && row.kind === "watchlist");
	expect(rows).toHaveLength(1);
	expect(rows[0]?.name).toBeNull();
});

test("adds a title idempotently, reports membership and removes it by metadata id", async () => {
	const added = await defaultListService.add("profile-adult", "movie-g");
	const again = await defaultListService.add("profile-adult", "movie-g");

	expect(again.id).toBe(added.id);
	expect(await selectPlaylistItems(db.client())).toHaveLength(1);
	expect(await defaultListService.isIn("profile-adult", "movie-g")).toEqual({ inDefaultList: true });
	expect(await defaultListService.isIn("profile-adult", "movie-r")).toEqual({ inDefaultList: false });

	await defaultListService.remove("profile-adult", "movie-g");
	await defaultListService.remove("profile-adult", "movie-g");

	expect(await defaultListService.isIn("profile-adult", "movie-g")).toEqual({ inDefaultList: false });
	expect(await selectPlaylistItems(db.client())).toEqual([]);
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
		await expect(defaultListService.add("profile-kids", "movie-g")).rejects.toMatchObject({
			category: "not_found",
			code: "playlists.title_not_found",
		});
	} finally {
		stub.restore();
	}

	expect(await selectPlaylistItems(db.client())).toEqual([]);
});

test("bulk add skips titles already listed and bulk remove counts only the titles taken off", async () => {
	await defaultListService.add("profile-adult", "movie-g");

	const added = await defaultListService.bulkAdd("profile-adult", ["movie-g", "movie-r", "show-1"]);
	const removed = await defaultListService.bulkRemove("profile-adult", ["movie-g", "show-1"]);

	expect(added).toEqual({ success: true, added: 2, removed: 0 });
	expect(removed).toEqual({ success: true, added: 0, removed: 2 });
	expect((await selectPlaylistItems(db.client())).map((row) => row.metadataId)).toEqual(["movie-r"]);
});

test("bulk add refuses the whole batch when a title is unknown", async () => {
	await expect(defaultListService.bulkAdd("profile-adult", ["movie-g", "movie-missing"])).rejects.toMatchObject({
		category: "not_found",
		code: "entity.not_found",
	});
	expect(await selectPlaylistItems(db.client())).toEqual([]);
});

test("bulk add refuses the whole batch when a title is hidden by the profile rating policy", async () => {
	await expect(defaultListService.bulkAdd("profile-kids", ["movie-g", "movie-r"])).rejects.toMatchObject({
		category: "not_found",
		code: "entity.not_found",
	});
	expect(await selectPlaylistItems(db.client())).toEqual([]);
});

test("clear empties the default list but keeps the list itself", async () => {
	const list = await defaultListService.get("profile-adult");
	await defaultListService.bulkAdd("profile-adult", ["movie-g", "movie-r"]);

	const cleared = await defaultListService.clear("profile-adult");

	expect(cleared).toEqual({ success: true, removed: 2 });
	const after = await defaultListService.get("profile-adult");
	expect(after.id).toBe(list.id);
	expect(after.itemCount).toBe(0);
});

test("toggles auto-remove on the default list, refuses a name and refuses deletion", async () => {
	const list = await defaultListService.get("profile-adult");

	const toggled = await playlistsService.update("profile-adult", list.id, { autoRemoveWatched: false });

	expect(toggled.autoRemoveWatched).toBe(false);
	await expect(playlistsService.update("profile-adult", list.id, { name: "Later" })).rejects.toMatchObject({
		category: "validation",
		code: "playlists.name_invalid",
	});
	await expect(playlistsService.remove("profile-adult", list.id)).rejects.toMatchObject({
		category: "conflict",
		code: "playlists.default_not_deletable",
	});
	expect(await defaultListService.get("profile-adult")).toMatchObject({ id: list.id, autoRemoveWatched: false });
});

test("counts hidden items and per-type totals over the filtered default list", async () => {
	await insertPlaylists(db.client(), {
		id: "list-kids",
		profileId: "profile-kids",
		kind: "watchlist",
		name: null,
		description: null,
		autoRemoveWatched: true,
		createdAt: ADDED_AT,
		updatedAt: ADDED_AT,
	});
	await insertPlaylistItems(db.client(), [
		{ id: "item-g", playlistId: "list-kids", metadataId: "movie-g", position: 0, addedAt: ADDED_AT },
		{ id: "item-r", playlistId: "list-kids", metadataId: "movie-r", position: 1, addedAt: ADDED_AT },
		{ id: "item-show", playlistId: "list-kids", metadataId: "show-1", position: 2, addedAt: ADDED_AT },
	]);

	const page = await defaultListService.listItems("profile-kids", {});
	const moviesOnly = await defaultListService.listItems("profile-kids", { type: "movie" });

	expect(page.hiddenCount).toBe(1);
	expect(page.total).toBe(2);
	expect(page.counts).toEqual({ movie: 1, tv_show: 1 });
	expect(page.data.map((row) => row.metadataId)).toEqual(["movie-g", "show-1"]);
	expect(moviesOnly.total).toBe(1);
	expect(moviesOnly.counts).toEqual({ movie: 1, tv_show: 1 });
	expect(moviesOnly.data.map((row) => row.metadataId)).toEqual(["movie-g"]);
});

test("the default list items page reads the playlist row once", async () => {
	await defaultListService.listItems("profile-adult", {});

	const { result: page, statements } = await countStatements(db.sqlite(), () => defaultListService.listItems("profile-adult", {}));

	expect(page.data).toEqual([]);
	// One playlist read plus the three visible-page statements (totals, one count aggregate, rows).
	expect(statements).toHaveLength(4);
});
