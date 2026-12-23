import { bench, suiteArgs, task } from "benchkit";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { playlistItemsRepository } from "@/repositories/playlists/playlist-items.repository";
import { playlistsRepository } from "@/repositories/playlists/playlists.repository";
import { addToDefaultList, removeFromDefaultList } from "@/services/playlists/default-list.service";

import { seedCatalog } from "./lib/seed.utils";

export const meta = {
	description: "Playlist/watchlist read paths on an isolated DB (forced default list, custom lists, paged items, counts, membership)",
};

const PROFILE_ID = "profile-bench";
/** Items per list: deep enough that a 24-item page is a real slice, small enough to seed fast. */
const ITEMS_PER_LIST = 200;

const args = suiteArgs();

console.log("[playlists] migrating isolated benchmark database...");
databaseFactory.migrate();
const seededRows = seedCatalog(databaseFactory.sqlite, {
	rows: args.rows,
	profile: { id: PROFILE_ID },
	analyze: true,
});

/** 1.6 has no playlist tables: the suite is inert there instead of failing the whole A/B side. */
const tableRow = databaseFactory.sqlite
	.query<{ n: number }, []>("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name IN ('playlists', 'playlist_items')")
	.get();
const hasPlaylistTables = (tableRow?.n ?? 0) === 2;
if (hasPlaylistTables) {
	const metadataIds = Array.from(
		{ length: Math.min(ITEMS_PER_LIST, seededRows) },
		(_, index) => `meta-${String(index + 1).padStart(7, "0")}`,
	);

	const defaultList = await playlistsRepository.ensureDefaultForProfile(PROFILE_ID);
	const customList = await playlistsRepository.insert({
		profileId: PROFILE_ID,
		kind: "custom",
		name: "Bench list",
		description: null,
		createdAt: new Date(),
		updatedAt: new Date(),
	});
	const addedAt = new Date();
	for (const [index, metadataId] of metadataIds.entries()) {
		await playlistItemsRepository.insert({ playlistId: defaultList.id, metadataId, position: index + 1, addedAt });
		await playlistItemsRepository.insert({ playlistId: customList.id, metadataId, position: index + 1, addedAt });
	}
	console.log(`[playlists] seeded 2 lists x ${metadataIds.length} items`);

	bench(
		"playlistsRepository.ensureDefaultForProfile (existing)",
		async () => await playlistsRepository.ensureDefaultForProfile(PROFILE_ID),
		{
			warmup: 5,
			iterations: args.iterations,
		},
	);

	bench(
		"playlistsRepository.listPage (all playlists)",
		async () => await playlistsRepository.listPage(PROFILE_ID, { limit: 24, offset: 0 }),
		{
			warmup: 5,
			iterations: args.iterations,
		},
	);

	bench(
		"playlistItemsRepository.countForPlaylist (200 items)",
		async () => await playlistItemsRepository.countForPlaylist(defaultList.id),
		{
			warmup: 5,
			iterations: args.iterations,
		},
	);

	bench(
		"playlistItemsRepository.findVisiblePage (default, 24)",
		async () => await playlistItemsRepository.findVisiblePage(defaultList.id, undefined, { offset: 0, limit: 24 }),
		{ warmup: 5, iterations: args.iterations },
	);

	bench(
		"playlistItemsRepository.findVisiblePage (default, addedAt desc, 24)",
		async () =>
			await playlistItemsRepository.findVisiblePage(defaultList.id, undefined, {
				offset: 0,
				limit: 24,
				sortBy: "addedAt",
				sortOrder: "desc",
			}),
		{ warmup: 5, iterations: args.iterations },
	);

	bench(
		"playlistItemsRepository.findVisiblePage (default, type=movie, 24)",
		async () =>
			await playlistItemsRepository.findVisiblePage(defaultList.id, undefined, { offset: 0, limit: 24, filters: { type: "movie" } }),
		{ warmup: 5, iterations: args.iterations },
	);

	bench(
		"playlistItemsRepository.findVisiblePage (custom, deep offset)",
		async () => await playlistItemsRepository.findVisiblePage(customList.id, undefined, { offset: 150, limit: 24 }),
		{ warmup: 5, iterations: args.iterations },
	);

	bench(
		`playlistItemsRepository.findDefaultListIds (batch ${metadataIds.length})`,
		async () => await playlistItemsRepository.findDefaultListIds(PROFILE_ID, metadataIds),
		{ warmup: 5, iterations: args.iterations },
	);

	// One add+remove cycle on the default list: the write path a watchlist toggle pays for.
	const toggleId = metadataIds[0] ?? "meta-0000001";
	bench(
		"defaultListService add+remove (one title)",
		async () => {
			await addToDefaultList(PROFILE_ID, toggleId);
			await removeFromDefaultList(PROFILE_ID, toggleId);
		},
		{ warmup: 5, iterations: args.iterations },
	);

	task("playlists: default list is unique per profile", async () => {
		const again = await playlistsRepository.ensureDefaultForProfile(PROFILE_ID);
		const all = await playlistsRepository.listPage(PROFILE_ID, { limit: 50, offset: 0 });
		const defaults = all.filter((playlist) => playlist.kind === "watchlist");

		return {
			ok: again.id === defaultList.id && defaults.length === 1,
			data: { defaultId: again.id, watchlists: defaults.length },
		};
	});
} else {
	console.log("[playlists] no playlist tables in this version - skipping");
}
