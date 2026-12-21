import { expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { profilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";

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
	insertProviders,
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
import { mergeMetadataTitles, previewMetadataMerge } from "./metadata-merge.service";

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

async function seedMovies(): Promise<{ libraryId: string }> {
	const [library] = await insertLibraries(db.client(), { name: "Films", type: "movies" });
	if (!library) throw new Error("library insert returned no row");
	await insertVerifiedUser(db.client(), "user-1", "Owner");
	await insertVerifiedUser(db.client(), "admin-1", "Admin");
	await insertProfiles(db.client(), { id: "p1", userId: "user-1", name: "One" });
	await insertProfiles(db.client(), { id: "p2", userId: "user-1", name: "Two" });
	await insertMetadata(db.client(), [
		{ id: "target", stableKey: "target", title: "Target", type: "movie", releaseDate: "2020-01-01" },
		{ id: "source-a", stableKey: "source-a", title: "A", type: "movie", releaseDate: "2020-01-01" },
		{ id: "source-b", stableKey: "source-b", title: "B", type: "movie", releaseDate: "2020-01-01" },
	]);
	await insertMovies(db.client(), [
		{ id: "m-target", stableKey: "m-target", metadataId: "target" },
		{ id: "m-a", stableKey: "m-a", metadataId: "source-a" },
		{ id: "m-b", stableKey: "m-b", metadataId: "source-b" },
	]);
	await insertMediaFiles(db.client(), [
		{
			id: "f-target",
			libraryId: library.id,
			metadataId: "target",
			movieId: "m-target",
			filePath: "/m/target.mkv",
			fileName: "target.mkv",
			duration: 1_200,
		},
		{ id: "f-a", libraryId: library.id, metadataId: "source-a", movieId: "m-a", filePath: "/m/a.mkv", fileName: "a.mkv", duration: 3_600 },
		{ id: "f-b", libraryId: library.id, metadataId: "source-b", movieId: "m-b", filePath: "/m/b.mkv", fileName: "b.mkv", duration: 2_400 },
	]);

	return { libraryId: library.id };
}

async function insertExternal(metadataId: string, identifierType: string, identifier: string): Promise<void> {
	await db.client().insert(schema.metadataExternalIds).values({ metadataId, identifierType, identifier });
}

async function insertRating(metadataId: string, source: string, value: number, votes: number): Promise<void> {
	await db.client().insert(schema.metadataRatings).values({ metadataId, source, value, votes });
}

async function insertNamedCollection(name: string): Promise<string> {
	const [row] = await db
		.client()
		.insert(schema.collections)
		.values({ stableKey: `c-${crypto.randomUUID()}`, name: `${name}-${crypto.randomUUID()}` })
		.returning({ id: schema.collections.id });
	if (!row) throw new Error("collection insert returned no row");

	return row.id;
}

const input = { targetId: "target", sourceIds: ["source-a", "source-b"] };

test("preview reports the moves and collisions without writing anything", async () => {
	await seedMovies();
	const shared = await insertNamedCollection("Shared");
	const onlyA = await insertNamedCollection("Only A");
	const onlyB = await insertNamedCollection("Only B");
	await db
		.client()
		.insert(schema.metadataCollections)
		.values([
			{ metadataId: "target", collectionId: shared, sortOrder: 0 },
			{ metadataId: "source-a", collectionId: shared, sortOrder: 5 },
			{ metadataId: "source-a", collectionId: onlyA, sortOrder: 1 },
			{ metadataId: "source-b", collectionId: onlyB, sortOrder: 2 },
		]);
	await insertExternal("source-a", "tmdb", "1");
	await insertExternal("source-b", "imdb", "tt2");
	await insertRating("target", "imdb", 8, 100);
	await insertRating("source-a", "imdb", 7, 10);
	await insertRating("source-b", "tmdb", 6, 20);
	await seedDefaultList("list-p1", "p1", ["target", "source-a"]);
	await seedDefaultList("list-p2", "p2", ["source-b"]);
	await insertUserRatings(db.client(), [
		{ id: "r-target", profileId: "p1", metadataId: "target", rating: 1 },
		{ id: "r-a", profileId: "p1", metadataId: "source-a", rating: 2 },
		{ id: "r-b", profileId: "p2", metadataId: "source-b", rating: 0 },
	]);
	await insertPlaybackProgress(db.client(), [
		{ id: "pg-a", profileId: "p1", mediaFileId: "f-a", position: 30, duration: 100, completed: false },
		{ id: "pg-b", profileId: "p2", mediaFileId: "f-b", position: 60, duration: 100, completed: false },
	]);
	await insertWatchedHistory(db.client(), [
		{ id: "h-a", profileId: "p1", mediaFileId: "f-a", watchedAt: new Date("2026-01-01T10:00:00Z"), isFullWatch: true, isManual: false },
	]);
	const filesBefore = await selectMediaFiles(db.client());

	const preview = await previewMetadataMerge(input);

	expect(preview).toMatchObject({
		dryRun: true,
		targetId: "target",
		sourceIds: ["source-a", "source-b"],
		counts: {
			sourcesProcessed: 2,
			sourcesDeleted: 2,
			mediaFilesMoved: 2,
			externalIdsMoved: 2,
			collectionsMoved: 2,
			collectionsSkipped: 1,
			providerRatingsMoved: 1,
			providerRatingsSkipped: 1,
			playlistItemsMoved: 1,
			playlistItemsSkipped: 1,
			userRatingsMoved: 1,
			userRatingsSkipped: 1,
			progressMoved: 2,
			historyMoved: 1,
		},
	});
	expect(preview.summary).toContain("2 media files");
	expect(preview.conflicts.filter((conflict) => conflict.resolution === "target_wins")).toHaveLength(4);
	expect(await selectMediaFiles(db.client())).toEqual(filesBefore);
});

test("merge repoints files, transfers provider ids and deletes the empty sources", async () => {
	await seedMovies();
	await insertExternal("source-a", "tmdb", "1");
	const [provider] = await insertProviders(db.client(), { stableKey: "tmdb-tv-1", name: "tmdb", entityType: "movie", externalId: "1" });
	if (!provider) throw new Error("provider insert returned no row");
	await db.client().insert(schema.metadataProviders).values({ metadataId: "source-a", providerId: provider.id });

	const result = await mergeMetadataTitles(input, { actorUserId: "admin-1" });

	expect(result.applied).toBe(true);
	expect(result.counts.mediaFilesMoved).toBe(2);
	expect(result.counts.externalIdsMoved).toBe(1);
	expect(result.counts.providerLinksMoved).toBe(1);
	const files = await selectMediaFiles(db.client());
	expect(
		files.map((file) => [file.id, file.metadataId]).toSorted((left, right) => String(left[0]).localeCompare(String(right[0]))),
	).toEqual([
		["f-a", "target"],
		["f-b", "target"],
		["f-target", "target"],
	]);
	expect(await selectMetadata(db.client())).toMatchObject([{ id: "target", runtimeSeconds: 3_600 }]);
	expect(await db.client().select().from(schema.metadataExternalIds)).toMatchObject([
		{ metadataId: "target", identifier: "1", identifierType: "tmdb" },
	]);
	expect(await db.client().select().from(schema.metadataProviders)).toMatchObject([{ metadataId: "target", providerId: provider.id }]);

	await waitFor(async () => (await selectAdminAuditLogs(db.client())).length > 0);
	const [entry] = await selectAdminAuditLogs(db.client());
	expect(entry).toMatchObject({ actorUserId: "admin-1", action: "update", resourceType: "metadata_merge", resourceId: "target" });
	expect(JSON.parse(entry?.afterJson ?? "{}")).toMatchObject({
		sourceIds: ["source-a", "source-b"],
		counts: { mediaFilesMoved: 2, sourcesDeleted: 2 },
	});
});

test("merge previews and moves continue watching pins from the source title onto the target", async () => {
	await seedMovies();
	await profilePreferencesRepository.setContinueWatchingPin({ profileId: "p1", metadataId: "source-a", pinned: true });
	await profilePreferencesRepository.setContinueWatchingPin({ profileId: "p2", metadataId: "source-a", pinned: true });
	await profilePreferencesRepository.setContinueWatchingPin({ profileId: "p2", metadataId: "target", pinned: true });
	expect(await profilePreferencesRepository.getContinueWatchingPins({ profileId: "p1" })).toEqual(["source-a"]);

	const preview = await previewMetadataMerge({ targetId: "target", sourceIds: ["source-a"] });

	expect(preview.summary).toContain("1 continue watching pin follows");
	expect(preview.summary).toContain("1 pin collision keeps the target's pin");
	expect(await profilePreferencesRepository.getContinueWatchingPins({ profileId: "p1" })).toEqual(["source-a"]);

	await mergeMetadataTitles({ targetId: "target", sourceIds: ["source-a"] });

	expect(await profilePreferencesRepository.getContinueWatchingPins({ profileId: "p1" })).toEqual(["target"]);
	expect(await profilePreferencesRepository.getContinueWatchingPins({ profileId: "p2" })).toEqual(["target"]);
});

test("collisions keep the target's collection order, rating and profile rows", async () => {
	await seedMovies();
	const shared = await insertNamedCollection("Shared");
	await db
		.client()
		.insert(schema.metadataCollections)
		.values([
			{ metadataId: "target", collectionId: shared, sortOrder: 0 },
			{ metadataId: "source-a", collectionId: shared, sortOrder: 9 },
		]);
	await insertRating("target", "imdb", 8, 100);
	await insertRating("source-a", "imdb", 2, 10);
	await seedDefaultList("list-p1", "p1", ["target", "source-a"]);
	await insertUserRatings(db.client(), [
		{ id: "r-target", profileId: "p1", metadataId: "target", rating: 1 },
		{ id: "r-a", profileId: "p1", metadataId: "source-a", rating: 2 },
	]);

	await mergeMetadataTitles({ targetId: "target", sourceIds: ["source-a"] });

	expect(await db.client().select().from(schema.metadataCollections)).toEqual([
		{ metadataId: "target", collectionId: shared, sortOrder: 0 },
	]);
	expect(await db.client().select().from(schema.metadataRatings)).toMatchObject([{ metadataId: "target", source: "imdb", value: 8 }]);
	expect(await selectPlaylistItems(db.client())).toMatchObject([{ playlistId: "list-p1", metadataId: "target", position: 0 }]);
	expect(await db.client().select().from(schema.userRatings)).toMatchObject([
		{ id: "r-target", profileId: "p1", metadataId: "target", rating: 1 },
	]);
});

async function seedShows(conflictingTitle: string | null = null): Promise<void> {
	await insertLibraries(db.client(), { name: "Shows", type: "tv_shows" });
	const [library] = await db.client().select({ id: schema.libraries.id }).from(schema.libraries).limit(1);
	if (!library) throw new Error("library insert returned no row");
	await insertMetadata(db.client(), [
		{ id: "target", stableKey: "target", title: "Show", type: "tv_show", releaseDate: "2020-01-01" },
		{ id: "source", stableKey: "source", title: "Show Duplicate", type: "tv_show", releaseDate: "2020-01-01" },
	]);
	await insertSeasons(db.client(), [
		{ id: "t-s1", stableKey: "t-s1", metadataId: "target", seasonNumber: 1 },
		{ id: "s-s1", stableKey: "s-s1", metadataId: "source", seasonNumber: 1 },
		{ id: "s-s2", stableKey: "s-s2", metadataId: "source", seasonNumber: 2 },
	]);
	await insertEpisodes(db.client(), [
		{ id: "t-e1", stableKey: "t-e1", seasonId: "t-s1", episodeType: "regular", episodeNumber: 1, title: "Pilot" },
		{ id: "s-e1", stableKey: "s-e1", seasonId: "s-s1", episodeType: "regular", episodeNumber: 1, title: conflictingTitle ?? "Pilot" },
		{ id: "s-e2", stableKey: "s-e2", seasonId: "s-s2", episodeType: "regular", episodeNumber: 1, title: "Two" },
	]);
	await insertMediaFiles(db.client(), [
		{ id: "t-f", libraryId: library.id, metadataId: "target", episodeId: "t-e1", filePath: "/tv/t.mkv", fileName: "t.mkv" },
		{ id: "s-f", libraryId: library.id, metadataId: "source", episodeId: "s-e1", filePath: "/tv/s.mkv", fileName: "s.mkv" },
		{ id: "s-f2", libraryId: library.id, metadataId: "source", episodeId: "s-e2", filePath: "/tv/s2.mkv", fileName: "s2.mkv" },
	]);
}

test("merge deduplicates matching episodes and moves unique seasons with their files", async () => {
	await seedShows();

	const result = await mergeMetadataTitles({ targetId: "target", sourceIds: ["source"] });

	expect(result.counts).toMatchObject({ episodesDeduplicated: 1, episodesTransferred: 1, seasonsTransferred: 1, mediaFilesMoved: 2 });
	const files = await selectMediaFiles(db.client());
	expect(files.find((file) => file.id === "s-f")?.episodeId).toBe("t-e1");
	expect(files.map((file) => file.metadataId)).toEqual(["target", "target", "target"]);
	const episodeIds = (await db.client().select({ id: schema.episodes.id }).from(schema.episodes)).map((row) => row.id);
	expect(episodeIds.toSorted((left, right) => left.localeCompare(right))).toEqual(["s-e2", "t-e1"]);
	expect(await db.client().select({ metadataId: schema.seasons.metadataId, id: schema.seasons.id }).from(schema.seasons)).toMatchObject([
		{ id: "t-s1", metadataId: "target" },
		{ id: "s-s2", metadataId: "target" },
	]);
});

test("refuses episodes that occupy the same slot with different titles", async () => {
	await seedShows("Different");

	await expect(mergeMetadataTitles({ targetId: "target", sourceIds: ["source"] })).rejects.toMatchObject({
		category: "conflict",
		code: "metadata.merge.episode_conflict",
	});
});

test("refuses the target as its own source", async () => {
	await seedMovies();

	await expect(previewMetadataMerge({ targetId: "target", sourceIds: ["target"] })).rejects.toMatchObject({
		category: "validation",
		code: "metadata.merge.same_id",
	});
});

test("refuses a foreign source and target", async () => {
	await seedMovies();

	await expect(previewMetadataMerge({ targetId: "missing", sourceIds: ["source-a"] })).rejects.toMatchObject({
		category: "not_found",
		code: "metadata.merge.foreign_target",
	});
	await expect(previewMetadataMerge({ targetId: "target", sourceIds: ["missing"] })).rejects.toMatchObject({
		category: "not_found",
		code: "metadata.merge.foreign_source",
	});
});

test("bounds the merge to twenty sources", async () => {
	await seedMovies();
	const sourceIds = Array.from({ length: 21 }, (_, index) => `source-${index}`);

	await expect(previewMetadataMerge({ targetId: "target", sourceIds })).rejects.toMatchObject({
		category: "validation",
		code: "metadata.merge.too_many_sources",
	});
});

test("refuses a merge with no sources and with a repeated source", async () => {
	await seedMovies();

	await expect(previewMetadataMerge({ targetId: "target", sourceIds: [] })).rejects.toMatchObject({
		category: "validation",
		code: "metadata.merge.no_sources",
	});
	await expect(previewMetadataMerge({ targetId: "target", sourceIds: ["source-a", "source-a"] })).rejects.toMatchObject({
		category: "validation",
		code: "metadata.merge.duplicate_source",
	});
});

test("a later source deduplicates against an episode moved by an earlier source", async () => {
	const [library] = await insertLibraries(db.client(), { name: "Shows", type: "tv_shows" });
	if (!library) throw new Error("library insert returned no row");
	await insertMetadata(db.client(), [
		{ id: "target", stableKey: "target", title: "Show", type: "tv_show", releaseDate: "2020-01-01" },
		{ id: "source-a", stableKey: "source-a", title: "Show A", type: "tv_show", releaseDate: "2020-01-01" },
		{ id: "source-b", stableKey: "source-b", title: "Show B", type: "tv_show", releaseDate: "2020-01-01" },
	]);
	await insertSeasons(db.client(), [
		{ id: "t-s1", stableKey: "t-s1", metadataId: "target", seasonNumber: 1 },
		{ id: "a-s1", stableKey: "a-s1", metadataId: "source-a", seasonNumber: 1 },
		{ id: "b-s1", stableKey: "b-s1", metadataId: "source-b", seasonNumber: 1 },
	]);
	await insertEpisodes(db.client(), [
		{ id: "t-e1", stableKey: "t-e1", seasonId: "t-s1", episodeType: "regular", episodeNumber: 1, title: "Pilot" },
		{ id: "a-e2", stableKey: "a-e2", seasonId: "a-s1", episodeType: "regular", episodeNumber: 2, title: "Two" },
		{ id: "b-e2", stableKey: "b-e2", seasonId: "b-s1", episodeType: "regular", episodeNumber: 2, title: "Two" },
	]);
	await insertMediaFiles(db.client(), [
		{ id: "t-f", libraryId: library.id, metadataId: "target", episodeId: "t-e1", filePath: "/tv/t.mkv", fileName: "t.mkv" },
		{ id: "a-f", libraryId: library.id, metadataId: "source-a", episodeId: "a-e2", filePath: "/tv/a.mkv", fileName: "a.mkv" },
		{ id: "b-f", libraryId: library.id, metadataId: "source-b", episodeId: "b-e2", filePath: "/tv/b.mkv", fileName: "b.mkv" },
	]);

	const preview = await previewMetadataMerge({ targetId: "target", sourceIds: ["source-a", "source-b"] });

	expect(preview.counts.episodesTransferred).toBe(1);
	expect(preview.counts.episodesDeduplicated).toBe(1);
	expect(preview.counts.seasonsTransferred).toBe(0);
	expect(preview.counts.mediaFilesMoved).toBe(2);
});

test("refuses a merge whose sources hold no data", async () => {
	await seedMovies();
	await insertMetadata(db.client(), [
		{ id: "empty-a", stableKey: "empty-a", title: "Empty A", type: "movie", releaseDate: "2020-01-01" },
		{ id: "empty-b", stableKey: "empty-b", title: "Empty B", type: "movie", releaseDate: "2020-01-01" },
	]);

	await expect(previewMetadataMerge({ targetId: "target", sourceIds: ["empty-a", "empty-b"] })).rejects.toMatchObject({
		category: "validation",
		code: "metadata.merge.no_op",
	});
});

test("rejects mixed types", async () => {
	await seedMovies();
	await insertMetadata(db.client(), { id: "show", stableKey: "show", title: "Show", type: "tv_show", releaseDate: "2020-01-01" });

	await expect(previewMetadataMerge({ targetId: "target", sourceIds: ["show"] })).rejects.toMatchObject({
		category: "validation",
		code: "metadata.merge.type_mismatch",
	});
});

test("keeps the target's primary provider id when a source carries another one", async () => {
	await seedMovies();
	await db.client().update(schema.metadata).set({ primaryProviderId: "tmdb" }).where(eq(schema.metadata.id, "target"));
	await insertExternal("source-a", "imdb", "tt1");
	await insertExternal("target", "tmdb", "1");

	await mergeMetadataTitles({ targetId: "target", sourceIds: ["source-a"] });

	const [row] = await db
		.client()
		.select({ primaryProviderId: schema.metadata.primaryProviderId })
		.from(schema.metadata)
		.where(eq(schema.metadata.id, "target"));
	expect(row?.primaryProviderId).toBe("tmdb");
	const externalIds = await db.client().select().from(schema.metadataExternalIds);
	expect(externalIds).toHaveLength(2);
	expect(externalIds).toContainEqual({ metadataId: "target", identifierType: "imdb", identifier: "tt1" });
	expect(externalIds).toContainEqual({ metadataId: "target", identifierType: "tmdb", identifier: "1" });
});

test("refuses the earliest conflicting source in input order with its slot", async () => {
	await insertLibraries(db.client(), { name: "Shows", type: "tv_shows" });
	await insertMetadata(db.client(), [
		{ id: "target", stableKey: "target", title: "Show", type: "tv_show", releaseDate: "2020-01-01" },
		{ id: "source-a", stableKey: "source-a", title: "Show A", type: "tv_show", releaseDate: "2020-01-01" },
		{ id: "source-b", stableKey: "source-b", title: "Show B", type: "tv_show", releaseDate: "2020-01-01" },
		{ id: "source-c", stableKey: "source-c", title: "Show C", type: "tv_show", releaseDate: "2020-01-01" },
	]);
	await insertSeasons(db.client(), [
		{ id: "t-s1", stableKey: "t-s1", metadataId: "target", seasonNumber: 1 },
		{ id: "a-s1", stableKey: "a-s1", metadataId: "source-a", seasonNumber: 1 },
		{ id: "b-s1", stableKey: "b-s1", metadataId: "source-b", seasonNumber: 1 },
		{ id: "c-s1", stableKey: "c-s1", metadataId: "source-c", seasonNumber: 1 },
	]);
	await insertEpisodes(db.client(), [
		{ id: "t-e1", stableKey: "t-e1", seasonId: "t-s1", episodeType: "regular", episodeNumber: 1, title: "Pilot" },
		{ id: "t-e2", stableKey: "t-e2", seasonId: "t-s1", episodeType: "regular", episodeNumber: 2, title: "Two" },
		{ id: "a-e1", stableKey: "a-e1", seasonId: "a-s1", episodeType: "regular", episodeNumber: 1, title: "Pilot" },
		{ id: "b-e2", stableKey: "b-e2", seasonId: "b-s1", episodeType: "regular", episodeNumber: 2, title: "Other" },
		{ id: "c-e1", stableKey: "c-e1", seasonId: "c-s1", episodeType: "regular", episodeNumber: 1, title: "Other" },
	]);

	await expect(previewMetadataMerge({ targetId: "target", sourceIds: ["source-a", "source-b", "source-c"] })).rejects.toMatchObject({
		category: "conflict",
		code: "metadata.merge.episode_conflict",
		params: { sourceId: "source-b", seasonNumber: "1", episodeNumber: "2" },
	});
});

test("refuses the first conflicting slot in episode order within one source", async () => {
	await insertLibraries(db.client(), { name: "Shows", type: "tv_shows" });
	await insertMetadata(db.client(), [
		{ id: "target", stableKey: "target", title: "Show", type: "tv_show", releaseDate: "2020-01-01" },
		{ id: "source", stableKey: "source", title: "Show Duplicate", type: "tv_show", releaseDate: "2020-01-01" },
	]);
	await insertSeasons(db.client(), [
		{ id: "t-s1", stableKey: "t-s1", metadataId: "target", seasonNumber: 1 },
		{ id: "t-s2", stableKey: "t-s2", metadataId: "target", seasonNumber: 2 },
		{ id: "s-s2", stableKey: "s-s2", metadataId: "source", seasonNumber: 2 },
		{ id: "s-s1", stableKey: "s-s1", metadataId: "source", seasonNumber: 1 },
	]);
	await insertEpisodes(db.client(), [
		{ id: "t-s1e9", stableKey: "t-s1e9", seasonId: "t-s1", episodeType: "regular", episodeNumber: 9, title: "Nine" },
		{ id: "t-s2e1", stableKey: "t-s2e1", seasonId: "t-s2", episodeType: "regular", episodeNumber: 1, title: "S2Pilot" },
		{ id: "s-s1e9", stableKey: "s-s1e9", seasonId: "s-s1", episodeType: "regular", episodeNumber: 9, title: "NotNine" },
		{ id: "s-s2e1", stableKey: "s-s2e1", seasonId: "s-s2", episodeType: "regular", episodeNumber: 1, title: "NotS2Pilot" },
	]);

	await expect(previewMetadataMerge({ targetId: "target", sourceIds: ["source"] })).rejects.toMatchObject({
		category: "conflict",
		code: "metadata.merge.episode_conflict",
		params: { sourceId: "source", seasonNumber: "1", episodeNumber: "9" },
	});
});

test("lists target-wins collisions in source order then field order", async () => {
	await seedMovies();
	await insertExternal("target", "tmdb", "1");
	await insertExternal("source-a", "tmdb", "9");
	await insertExternal("source-a", "tvdb", "3");
	await insertExternal("source-b", "tmdb", "8");
	await insertRating("target", "imdb", 8, 100);
	await insertRating("source-a", "imdb", 1, 10);
	await insertRating("source-b", "tmdb", 2, 10);
	await seedDefaultList("list-p1", "p1", ["target", "source-a"]);
	await seedDefaultList("list-p2", "p2", ["source-a", "source-b"]);
	await insertUserRatings(db.client(), [
		{ id: "r-target", profileId: "p1", metadataId: "target", rating: 1 },
		{ id: "r-a", profileId: "p1", metadataId: "source-a", rating: 2 },
	]);

	const preview = await previewMetadataMerge(input);

	expect(preview.conflicts).toEqual([
		{ sourceId: "source-a", kind: "external_id", detail: "tmdb", resolution: "target_wins" },
		{ sourceId: "source-a", kind: "provider_rating", detail: "imdb", resolution: "target_wins" },
		{ sourceId: "source-a", kind: "playlist_item", detail: "list-p1", resolution: "target_wins" },
		{ sourceId: "source-a", kind: "user_rating", detail: "p1", resolution: "target_wins" },
		{ sourceId: "source-b", kind: "external_id", detail: "tmdb", resolution: "target_wins" },
		{ sourceId: "source-b", kind: "playlist_item", detail: "list-p2", resolution: "target_wins" },
	]);
});

test("a later source deduplicates against a moved episode with a different title", async () => {
	const [library] = await insertLibraries(db.client(), { name: "Shows", type: "tv_shows" });
	if (!library) throw new Error("library insert returned no row");
	await insertMetadata(db.client(), [
		{ id: "target", stableKey: "target", title: "Show", type: "tv_show", releaseDate: "2020-01-01" },
		{ id: "source-a", stableKey: "source-a", title: "Show A", type: "tv_show", releaseDate: "2020-01-01" },
		{ id: "source-b", stableKey: "source-b", title: "Show B", type: "tv_show", releaseDate: "2020-01-01" },
	]);
	await insertSeasons(db.client(), [
		{ id: "t-s1", stableKey: "t-s1", metadataId: "target", seasonNumber: 1 },
		{ id: "a-s1", stableKey: "a-s1", metadataId: "source-a", seasonNumber: 1 },
		{ id: "b-s1", stableKey: "b-s1", metadataId: "source-b", seasonNumber: 1 },
	]);
	await insertEpisodes(db.client(), [
		{ id: "t-e1", stableKey: "t-e1", seasonId: "t-s1", episodeType: "regular", episodeNumber: 1, title: "Pilot" },
		{ id: "a-e2", stableKey: "a-e2", seasonId: "a-s1", episodeType: "regular", episodeNumber: 2, title: "Two" },
		{ id: "b-e2", stableKey: "b-e2", seasonId: "b-s1", episodeType: "regular", episodeNumber: 2, title: "Other" },
	]);
	await insertMediaFiles(db.client(), [
		{ id: "a-f", libraryId: library.id, metadataId: "source-a", episodeId: "a-e2", filePath: "/tv/a.mkv", fileName: "a.mkv" },
		{ id: "b-f", libraryId: library.id, metadataId: "source-b", episodeId: "b-e2", filePath: "/tv/b.mkv", fileName: "b.mkv" },
	]);

	const preview = await previewMetadataMerge({ targetId: "target", sourceIds: ["source-a", "source-b"] });

	expect(preview.counts.episodesTransferred).toBe(1);
	expect(preview.counts.episodesDeduplicated).toBe(1);
	expect(preview.counts.mediaFilesMoved).toBe(2);
});

test("refuses a later source that conflicts with a transferred season", async () => {
	await insertLibraries(db.client(), { name: "Shows", type: "tv_shows" });
	await insertMetadata(db.client(), [
		{ id: "target", stableKey: "target", title: "Show", type: "tv_show", releaseDate: "2020-01-01" },
		{ id: "source-a", stableKey: "source-a", title: "Show A", type: "tv_show", releaseDate: "2020-01-01" },
		{ id: "source-b", stableKey: "source-b", title: "Show B", type: "tv_show", releaseDate: "2020-01-01" },
	]);
	await insertSeasons(db.client(), [
		{ id: "t-s1", stableKey: "t-s1", metadataId: "target", seasonNumber: 1 },
		{ id: "a-s2", stableKey: "a-s2", metadataId: "source-a", seasonNumber: 2 },
		{ id: "b-s2", stableKey: "b-s2", metadataId: "source-b", seasonNumber: 2 },
	]);
	await insertEpisodes(db.client(), [
		{ id: "t-e1", stableKey: "t-e1", seasonId: "t-s1", episodeType: "regular", episodeNumber: 1, title: "Pilot" },
		{ id: "a-s2e1", stableKey: "a-s2e1", seasonId: "a-s2", episodeType: "regular", episodeNumber: 1, title: "Alpha" },
		{ id: "b-s2e1", stableKey: "b-s2e1", seasonId: "b-s2", episodeType: "regular", episodeNumber: 1, title: "Beta" },
	]);

	await expect(previewMetadataMerge({ targetId: "target", sourceIds: ["source-a", "source-b"] })).rejects.toMatchObject({
		category: "conflict",
		code: "metadata.merge.episode_conflict",
		params: { sourceId: "source-b", seasonNumber: "2", episodeNumber: "1" },
	});
});
