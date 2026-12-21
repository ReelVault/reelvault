import { expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";

import {
	insertEpisodes,
	insertLibraries,
	insertMediaFiles,
	insertMetadata,
	insertMovies,
	insertPlaybackProgress,
	insertPlaylistItems,
	insertPlaylists,
	insertProfiles,
	insertSeasons,
	insertUserRatings,
	insertVerifiedUser,
	insertWatchedHistory,
	selectAdminAuditLogs,
	selectMediaFiles,
	selectMetadata,
	selectPlaylistItems,
} from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../../tests/helpers/wait.helper";
import { previewMetadataSplit, splitMetadataTitle } from "./metadata-split.service";

const db = useTestDatabase();

/** One profile's system default list holding the given titles in order. */
async function seedDefaultList(playlistId: string, profileId: string, metadataIds: readonly string[]): Promise<void> {
	const when = new Date("2026-01-01T00:00:00Z");
	await insertPlaylists(db.client(), {
		id: playlistId,
		profileId,
		kind: "watchlist",
		name: null,
		description: null,
		autoRemoveWatched: true,
		createdAt: when,
		updatedAt: when,
	});
	await insertPlaylistItems(
		db.client(),
		metadataIds.map((metadataId, index) => ({ id: `${playlistId}-item-${index}`, playlistId, metadataId, position: index, addedAt: when })),
	);
}

async function seedLibraries(): Promise<{ first: string; second: string }> {
	const rows = await insertLibraries(db.client(), [
		{ name: "Films A", type: "movies" },
		{ name: "Films B", type: "movies" },
	]);
	const first = rows[0]?.id;
	const second = rows[1]?.id;
	if (!(first && second)) throw new Error("library insert returned no rows");

	return { first, second };
}

async function seedMovie(libraryA: string, libraryB: string, titleA: string, titleB: string): Promise<void> {
	await insertVerifiedUser(db.client(), "user-1", "Owner");
	await insertVerifiedUser(db.client(), "admin-1", "Admin");
	await insertProfiles(db.client(), { id: "p1", userId: "user-1", name: "One" });
	await insertMetadata(db.client(), { id: "original", stableKey: "original", title: "Show", type: "movie", releaseDate: "2020-01-01" });
	await insertMovies(db.client(), { id: "m-original", stableKey: "m-original", metadataId: "original" });
	await insertMediaFiles(db.client(), [
		{
			id: "f-a",
			libraryId: libraryA,
			metadataId: "original",
			movieId: "m-original",
			filePath: `/media/${titleA}/one.mkv`,
			fileName: "one.mkv",
			duration: 1_800,
		},
		{
			id: "f-b",
			libraryId: libraryB,
			metadataId: "original",
			movieId: "m-original",
			filePath: `/media/${titleB}/two.mkv`,
			fileName: "two.mkv",
			duration: 2_700,
		},
	]);
}

test("preview by library reports the groups and writes nothing", async () => {
	const libraries = await seedLibraries();
	await seedMovie(libraries.first, libraries.second, "Show A", "Show B");

	const before = await selectMediaFiles(db.client());
	const preview = await previewMetadataSplit({ metadataId: "original", mode: "library" });

	expect(preview).toMatchObject({
		dryRun: true,
		metadataId: "original",
		mode: "library",
		counts: { groupsFound: 2, groupsCreated: 1, mediaFilesMoved: 1, mediaFilesKept: 1, moviesCreated: 1 },
	});
	expect(preview.groups.map((group) => [group.grouping, group.title, group.fileIds.length, group.keepsOriginal])).toEqual([
		["library", "Show", 1, true],
		["library", "Show (Films B)", 1, false],
	]);
	expect(await selectMediaFiles(db.client())).toEqual(before);
});

test("split by library creates a minimal title and keeps the largest group on the original", async () => {
	const libraries = await seedLibraries();
	await seedMovie(libraries.first, libraries.second, "Show A", "Show B");

	const result = await splitMetadataTitle({ metadataId: "original", mode: "library" }, { actorUserId: "admin-1" });

	expect(result.applied).toBe(true);
	expect(result.counts).toMatchObject({ groupsCreated: 1, mediaFilesMoved: 1, mediaFilesKept: 1 });
	expect(result.newMetadataIds).toHaveLength(1);
	const created = (await selectMetadata(db.client())).find((row) => row.id !== "original");
	expect(created).toMatchObject({
		title: "Show (Films B)",
		type: "movie",
		releaseDate: "2020-01-01",
		primaryProviderId: null,
		runtimeSeconds: 2_700,
	});
	const files = await selectMediaFiles(db.client());
	expect(files.find((file) => file.id === "f-a")?.metadataId).toBe("original");
	expect(files.find((file) => file.id === "f-b")?.metadataId).toBe(created?.id);
	expect((await selectMetadata(db.client())).find((row) => row.id === "original")).toMatchObject({ runtimeSeconds: 1_800 });
	expect(await db.client().select().from(schema.movies)).toHaveLength(2);

	await waitFor(async () => (await selectAdminAuditLogs(db.client())).length > 0);
	const [entry] = await selectAdminAuditLogs(db.client());
	expect(entry).toMatchObject({ actorUserId: "admin-1", action: "create", resourceType: "metadata_split", resourceId: "original" });
	expect(JSON.parse(entry?.afterJson ?? "{}")).toMatchObject({ mode: "library", counts: { groupsCreated: 1, mediaFilesMoved: 1 } });
});

test("split by folder uses the folder name as the new title when there is no provider id", async () => {
	const libraries = await seedLibraries();
	await seedMovie(libraries.first, libraries.second, "Show A", "Show B");

	const preview = await previewMetadataSplit({ metadataId: "original", mode: "folder" });

	expect(preview.groups.map((group) => [group.grouping, group.label, group.title])).toEqual([
		["folder", "Show A", "Show"],
		["folder", "Show B", "Show B"],
	]);
	expect(preview.counts.providerIdsCreated).toBe(0);

	const result = await splitMetadataTitle({ metadataId: "original", mode: "folder" });
	const created = (await selectMetadata(db.client())).find((row) => row.id !== "original");
	expect(created).toMatchObject({ title: "Show B", primaryProviderId: null });
	expect(result.groups.find((group) => !group.keepsOriginal)?.providerIds).toEqual({});
});

test("split by folder groups provider tags and links the derived provider id", async () => {
	const libraries = await seedLibraries();
	await seedMovie(libraries.first, libraries.second, "Show {tmdb-11}", "Other {imdb-tt22}");

	const preview = await previewMetadataSplit({ metadataId: "original", mode: "folder" });

	expect(preview.groups.map((group) => [group.grouping, group.title, group.providerIds])).toEqual([
		["provider", "Show", { tmdb: "11" }],
		["provider", "Other", { imdb: "tt22" }],
	]);
	expect(preview.counts.providerIdsCreated).toBe(1);

	await splitMetadataTitle({ metadataId: "original", mode: "folder" });
	const created = (await selectMetadata(db.client())).find((row) => row.id !== "original");
	expect(created).toMatchObject({ title: "Other", primaryProviderId: "imdb" });
	expect(await db.client().select().from(schema.metadataExternalIds)).toMatchObject([
		{ metadataId: created?.id, identifierType: "imdb", identifier: "tt22" },
	]);
});

test("folders sharing a provider id stay in one group", async () => {
	const libraries = await seedLibraries();
	await seedMovie(libraries.first, libraries.second, "Show {tmdb-11}", "Show {tmdb-11}");

	await expect(previewMetadataSplit({ metadataId: "original", mode: "folder" })).rejects.toMatchObject({
		category: "validation",
		code: "metadata.split.no_op",
	});
});

test("split moves seasons and their files to the new title", async () => {
	const libraries = await seedLibraries();
	await insertMetadata(db.client(), { id: "original", stableKey: "original", title: "Show", type: "tv_show", releaseDate: "2020-01-01" });
	await insertSeasons(db.client(), [
		{ id: "s1", stableKey: "s1", metadataId: "original", seasonNumber: 1 },
		{ id: "s2", stableKey: "s2", metadataId: "original", seasonNumber: 2 },
	]);
	await insertEpisodes(db.client(), [
		{ id: "e1", stableKey: "e1", seasonId: "s1", episodeType: "regular", episodeNumber: 1 },
		{ id: "e2", stableKey: "e2", seasonId: "s2", episodeType: "regular", episodeNumber: 1 },
	]);
	await insertMediaFiles(db.client(), [
		{
			id: "f-a",
			libraryId: libraries.first,
			metadataId: "original",
			episodeId: "e1",
			filePath: "/media/Show A/one.mkv",
			fileName: "one.mkv",
		},
		{
			id: "f-b",
			libraryId: libraries.second,
			metadataId: "original",
			episodeId: "e2",
			filePath: "/media/Show B/two.mkv",
			fileName: "two.mkv",
		},
	]);

	const result = await splitMetadataTitle({ metadataId: "original", mode: "folder" });

	expect(result.counts).toMatchObject({ seasonsMoved: 1, episodesMoved: 1, mediaFilesMoved: 1, moviesCreated: 0 });
	const created = (await selectMetadata(db.client())).find((row) => row.id !== "original");
	expect(
		await db.client().select({ metadataId: schema.seasons.metadataId }).from(schema.seasons).where(eq(schema.seasons.id, "s2")),
	).toMatchObject([{ metadataId: created?.id }]);
	expect(
		await db.client().select({ metadataId: schema.seasons.metadataId }).from(schema.seasons).where(eq(schema.seasons.id, "s1")),
	).toMatchObject([{ metadataId: "original" }]);
});

test("split counts every episode of a moved season", async () => {
	const libraries = await seedLibraries();
	await insertMetadata(db.client(), { id: "original", stableKey: "original", title: "Show", type: "tv_show", releaseDate: "2020-01-01" });
	await insertSeasons(db.client(), [
		{ id: "s1", stableKey: "s1", metadataId: "original", seasonNumber: 1 },
		{ id: "s2", stableKey: "s2", metadataId: "original", seasonNumber: 2 },
	]);
	await insertEpisodes(db.client(), [
		{ id: "e1", stableKey: "e1", seasonId: "s1", episodeType: "regular", episodeNumber: 1 },
		{ id: "e2a", stableKey: "e2a", seasonId: "s2", episodeType: "regular", episodeNumber: 1 },
		{ id: "e2b", stableKey: "e2b", seasonId: "s2", episodeType: "regular", episodeNumber: 2 },
		{ id: "e2c", stableKey: "e2c", seasonId: "s2", episodeType: "regular", episodeNumber: 3 },
	]);
	await insertMediaFiles(db.client(), [
		{
			id: "f-a",
			libraryId: libraries.first,
			metadataId: "original",
			episodeId: "e1",
			filePath: "/media/Show A/one.mkv",
			fileName: "one.mkv",
		},
		{
			id: "f-b",
			libraryId: libraries.second,
			metadataId: "original",
			episodeId: "e2b",
			filePath: "/media/Show B/two.mkv",
			fileName: "two.mkv",
		},
	]);

	const preview = await previewMetadataSplit({ metadataId: "original", mode: "library" });

	expect(preview.counts.seasonsMoved).toBe(1);
	expect(preview.counts.episodesMoved).toBe(3);
	expect(preview.counts.mediaFilesMoved).toBe(1);
});

test("dependent metadata rows are copied and progress follows the moved file", async () => {
	const libraries = await seedLibraries();
	await seedMovie(libraries.first, libraries.second, "Show A", "Show B");
	const [collection] = await db
		.client()
		.insert(schema.collections)
		.values({ stableKey: "coll", name: "Collection" })
		.returning({ id: schema.collections.id });
	if (!collection) throw new Error("collection insert returned no row");
	await db.client().insert(schema.metadataCollections).values({ metadataId: "original", collectionId: collection.id, sortOrder: 2 });
	await db.client().insert(schema.metadataRatings).values({ metadataId: "original", source: "imdb", value: 8, votes: 10 });
	await seedDefaultList("list-p1", "p1", ["original"]);
	await insertUserRatings(db.client(), { id: "r1", profileId: "p1", metadataId: "original", rating: 2 });
	await insertPlaybackProgress(db.client(), [
		{ id: "pg-b", profileId: "p1", mediaFileId: "f-b", position: 30, duration: 100, completed: false },
	]);
	await insertWatchedHistory(db.client(), [
		{ id: "h-b", profileId: "p1", mediaFileId: "f-b", watchedAt: new Date("2026-01-01T10:00:00Z"), isFullWatch: false, isManual: false },
	]);

	const result = await splitMetadataTitle({ metadataId: "original", mode: "folder" });

	expect(result.counts).toMatchObject({
		collectionsCopied: 1,
		providerRatingsCopied: 1,
		playlistItemsCopied: 1,
		userRatingsCopied: 1,
		progressMoved: 1,
		historyMoved: 1,
	});
	const created = (await selectMetadata(db.client())).find((row) => row.id !== "original");
	expect(created?.ratingValue).toBe(8);
	expect(await db.client().select().from(schema.metadataCollections)).toMatchObject([
		{ metadataId: "original" },
		{ metadataId: created?.id, sortOrder: 2 },
	]);
	expect(await db.client().select().from(schema.playbackProgress)).toMatchObject([{ id: "pg-b", mediaFileId: "f-b" }]);
	expect(await selectPlaylistItems(db.client())).toMatchObject([
		{ playlistId: "list-p1", metadataId: "original", position: 0 },
		{ playlistId: "list-p1", metadataId: created?.id, position: 1 },
	]);
	expect(await db.client().select().from(schema.watchedHistory)).toMatchObject([{ id: "h-b", mediaFileId: "f-b" }]);
});

test("a season used by both groups stays on the original and is reported as a conflict", async () => {
	const libraries = await seedLibraries();
	await insertMetadata(db.client(), { id: "original", stableKey: "original", title: "Show", type: "tv_show", releaseDate: "2020-01-01" });
	await insertSeasons(db.client(), { id: "s1", stableKey: "s1", metadataId: "original", seasonNumber: 1 });
	await insertEpisodes(db.client(), { id: "e1", stableKey: "e1", seasonId: "s1", episodeType: "regular", episodeNumber: 1 });
	await insertMediaFiles(db.client(), [
		{
			id: "f-a",
			libraryId: libraries.first,
			metadataId: "original",
			episodeId: "e1",
			filePath: "/media/Show A/one.mkv",
			fileName: "one.mkv",
		},
		{
			id: "f-b",
			libraryId: libraries.second,
			metadataId: "original",
			episodeId: "e1",
			filePath: "/media/Show B/two.mkv",
			fileName: "two.mkv",
		},
	]);

	const preview = await previewMetadataSplit({ metadataId: "original", mode: "folder" });

	expect(preview.conflicts).toMatchObject([{ groupKey: "season:s1", kind: "shared_season", resolution: "kept_on_original" }]);
	expect(preview.counts.seasonsMoved).toBe(0);

	await splitMetadataTitle({ metadataId: "original", mode: "folder" });
	expect(await db.client().select({ metadataId: schema.seasons.metadataId }).from(schema.seasons)).toMatchObject([
		{ metadataId: "original" },
	]);
});

test("a colliding folder title gets a numeric suffix", async () => {
	const libraries = await seedLibraries();
	await seedMovie(libraries.first, libraries.second, "Show A", "Show");

	const preview = await previewMetadataSplit({ metadataId: "original", mode: "folder" });

	expect(preview.conflicts).toMatchObject([{ kind: "title_suffixed", detail: "Show (2)", resolution: "suffixed" }]);
	expect(preview.groups.find((group) => !group.keepsOriginal)?.title).toBe("Show (2)");
});

test("refuses a foreign title and a title without files", async () => {
	const libraries = await seedLibraries();

	await expect(previewMetadataSplit({ metadataId: "missing", mode: "library" })).rejects.toMatchObject({
		category: "not_found",
		code: "metadata.split.foreign_metadata",
	});
	await insertMetadata(db.client(), { id: "original", stableKey: "original", title: "Show", type: "movie", releaseDate: "2020-01-01" });
	await insertMovies(db.client(), { id: "m-original", stableKey: "m-original", metadataId: "original" });
	await expect(previewMetadataSplit({ metadataId: "original", mode: "library" })).rejects.toMatchObject({
		category: "validation",
		code: "metadata.split.no_files",
	});

	await insertMediaFiles(db.client(), {
		id: "only",
		libraryId: libraries.first,
		metadataId: "original",
		movieId: "m-original",
		filePath: "/media/Show/one.mkv",
		fileName: "one.mkv",
	});
	await expect(previewMetadataSplit({ metadataId: "original", mode: "library" })).rejects.toMatchObject({
		category: "validation",
		code: "metadata.split.no_op",
	});
});

test("a folder prefix limits the split to the matching files", async () => {
	const libraries = await seedLibraries();
	await insertMetadata(db.client(), { id: "original", stableKey: "original", title: "Show", type: "movie", releaseDate: "2020-01-01" });
	await insertMovies(db.client(), { id: "m-original", stableKey: "m-original", metadataId: "original" });
	await insertMediaFiles(db.client(), [
		{
			id: "f-a",
			libraryId: libraries.first,
			metadataId: "original",
			movieId: "m-original",
			filePath: "/media/Group1/Show A/one.mkv",
			fileName: "one.mkv",
		},
		{
			id: "f-b",
			libraryId: libraries.first,
			metadataId: "original",
			movieId: "m-original",
			filePath: "/media/Group1/Show B/two.mkv",
			fileName: "two.mkv",
		},
		{
			id: "f-c",
			libraryId: libraries.first,
			metadataId: "original",
			movieId: "m-original",
			filePath: "/media/Group2/Show C/three.mkv",
			fileName: "three.mkv",
		},
	]);

	const preview = await previewMetadataSplit({ metadataId: "original", mode: "folder", pathPrefix: "/media/Group1/" });

	expect(preview.counts).toMatchObject({ groupsFound: 2, groupsCreated: 1, mediaFilesMoved: 1, mediaFilesKept: 1 });
	expect(preview.groups.map((group) => group.fileIds)).toEqual([["f-a"], ["f-b"]]);
});
