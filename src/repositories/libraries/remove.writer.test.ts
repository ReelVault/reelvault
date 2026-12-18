import { afterEach, describe, expect, test } from "bun:test";
import { eq, inArray } from "drizzle-orm";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { refreshFolderPath } from "@/repositories/catalog/metadata/folder-path.writer";
import { rebuildMediaStats, resetCatalogMediaStatsCache } from "@/repositories/media/media-stats.repository";
import { insertMovieMediaFile } from "../../../tests/helpers/media.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { createLibraryStatsCaches } from "./libraries-tables.utils";
import { deleteWithDependents } from "./remove.writer";

const db = useTestDatabase();

afterEach(() => resetCatalogMediaStatsCache());

async function seedMedia(client: ReturnType<typeof db.client>, count: number) {
	const mediaIds: string[] = [];
	for (let index = 0; index < count; index++) {
		const id = await insertMovieMediaFile(client, `/media/movie-${index}.mkv`, `movie-${index}`);
		mediaIds.push(id);
		await client.update(schema.mediaFiles).set({ size: 100 }).where(eq(schema.mediaFiles.id, id));
	}

	await client.insert(schema.mediaArtifacts).values(
		mediaIds.map((mediaFileId, index) => ({
			id: `artifact-${index}`,
			stableKey: `artifact-stable-${index}`,
			mediaFileId,
			pluginId: "core",
			kind: "chapters" as const,
			contentType: "text/vtt",
			storageKey: `artifact-storage-${index}`,
		})),
	);
	await client.insert(schema.subtitles).values(
		mediaIds.map((mediaFileId, index) => ({
			id: `subtitle-${index}`,
			mediaFileId,
			language: "en",
			format: "vtt",
			type: "external" as const,
			filePath: `/subtitles/${index}.vtt`,
		})),
	);

	const [firstMedia] = await client
		.select({ libraryId: schema.mediaFiles.libraryId })
		.from(schema.mediaFiles)
		.where(eq(schema.mediaFiles.id, mediaIds[0] ?? ""));
	if (!firstMedia) throw new Error("Expected the seeded media file");

	return { mediaIds, libraryId: firstMedia.libraryId };
}

async function countLibraryMedia(client: ReturnType<typeof db.client>, libraryId: string) {
	const rows = await client.select({ id: schema.mediaFiles.id }).from(schema.mediaFiles).where(eq(schema.mediaFiles.libraryId, libraryId));

	return rows.length;
}

function storedRuntime(metadataId: string): number | null {
	const row = db.sqlite().query("SELECT runtime_seconds AS value FROM metadata WHERE id = ?").get(metadataId) as
		| { value: number | null }
		| undefined;

	return row?.value ?? null;
}

function storedFolder(metadataId: string): string | null {
	const row = db.sqlite().query("SELECT folder_path AS value FROM metadata WHERE id = ?").get(metadataId) as
		| { value: string | null }
		| undefined;

	return row?.value ?? null;
}

/** A second library with one 500-byte file keeps the rebuilt catalog stats nonzero. */
async function seedStatsBaseline(client: ReturnType<typeof db.client>): Promise<void> {
	await client.insert(schema.libraries).values({ id: "other-lib", name: "Other Movies", type: "movies" });
	await client.insert(schema.metadata).values({
		id: "other-meta",
		stableKey: "other-meta",
		title: "Other",
		type: "movie",
		releaseDate: "2020-01-01",
	});
	await client.insert(schema.movies).values({ id: "other-movie", stableKey: "other-movie", metadataId: "other-meta" });
	await client.insert(schema.mediaFiles).values({
		id: "other-file",
		libraryId: "other-lib",
		metadataId: "other-meta",
		movieId: "other-movie",
		filePath: "/media/other.mkv",
		fileName: "other.mkv",
		size: 500,
	});
	await rebuildMediaStats();
}

describe("deleteWithDependents summaries", () => {
	test("deleting a library lowers the runtime of a title shared with another library", async () => {
		const client = db.client();
		const { mediaIds, libraryId } = await seedMedia(client, 1);
		const [file] = await client
			.select({
				metadataId: schema.mediaFiles.metadataId,
				movieId: schema.mediaFiles.movieId,
			})
			.from(schema.mediaFiles)
			.where(eq(schema.mediaFiles.id, mediaIds[0] ?? ""));
		if (!file) throw new Error("Expected the seeded media file");

		await client
			.update(schema.mediaFiles)
			.set({ duration: 7_200 })
			.where(eq(schema.mediaFiles.id, mediaIds[0] ?? ""));
		await client.insert(schema.libraries).values({ id: "second-lib", name: "Second", type: "movies" });
		await client.insert(schema.mediaFiles).values({
			id: "second-file",
			libraryId: "second-lib",
			metadataId: file.metadataId,
			movieId: file.movieId,
			filePath: "/media/second.mkv",
			fileName: "second.mkv",
			duration: 1_200,
		});
		await client.update(schema.metadata).set({ runtimeSeconds: 7_200 }).where(eq(schema.metadata.id, file.metadataId));

		await deleteWithDependents(createLibraryStatsCaches(), libraryId);

		expect(storedRuntime(file.metadataId)).toBe(1_200);
	});

	test("deleting a library moves the folder of a shared title to the remaining library's path", async () => {
		const client = db.client();
		const { mediaIds, libraryId } = await seedMedia(client, 1);
		const [file] = await client
			.select({ metadataId: schema.mediaFiles.metadataId, movieId: schema.mediaFiles.movieId })
			.from(schema.mediaFiles)
			.where(eq(schema.mediaFiles.id, mediaIds[0] ?? ""));
		if (!file) throw new Error("Expected the seeded media file");

		await client.insert(schema.libraryPaths).values({ libraryId, stableKey: "first-path", path: "/media/first" });
		await client.insert(schema.libraries).values({ id: "second-lib", name: "Second", type: "movies" });
		await client.insert(schema.libraryPaths).values({ libraryId: "second-lib", stableKey: "second-path", path: "/media/second" });
		await client.insert(schema.mediaFiles).values({
			id: "second-file",
			libraryId: "second-lib",
			metadataId: file.metadataId,
			movieId: file.movieId,
			filePath: "/media/second.mkv",
			fileName: "second.mkv",
		});
		await refreshFolderPath([file.metadataId]);
		expect(storedFolder(file.metadataId)).toBe("/media/first");

		await deleteWithDependents(createLibraryStatsCaches(), libraryId);

		expect(storedFolder(file.metadataId)).toBe("/media/second");
	});
});

describe("deleteWithDependents paging", () => {
	test("deletes each page's files before collecting the next page", async () => {
		const client = db.client();
		const { mediaIds, libraryId } = await seedMedia(client, 5);
		const remainingPerPage: number[] = [];
		const cleanupKeys: string[] = [];

		const result = await deleteWithDependents(createLibraryStatsCaches(), libraryId, {
			pageSize: 2,
			onPageCleanup: async (plan) => {
				remainingPerPage.push(await countLibraryMedia(client, libraryId));
				cleanupKeys.push(...plan.artifactStorageKeys);
			},
		});

		expect(remainingPerPage).toEqual([3, 1, 0]);
		expect(result).toEqual({ pages: 3, mediaFiles: 5, artifactStorageKeys: 5, subtitleFilePaths: 5, subtitleIds: 5 });
		expect(cleanupKeys.toSorted()).toEqual([
			"artifact-storage-0",
			"artifact-storage-1",
			"artifact-storage-2",
			"artifact-storage-3",
			"artifact-storage-4",
		]);
		expect(
			await client.select({ id: schema.mediaFiles.id }).from(schema.mediaFiles).where(inArray(schema.mediaFiles.id, mediaIds)),
		).toEqual([]);
		expect(await client.select({ id: schema.libraries.id }).from(schema.libraries).where(eq(schema.libraries.id, libraryId))).toEqual([]);
	});

	test("deleting a library removes its image row once no owner references it", async () => {
		const client = db.client();
		const { libraryId } = await seedMedia(client, 1);
		await client.insert(schema.images).values({
			id: "library-image",
			stableKey: "library-image-stable",
			localPath: "/images/libraries/library-image.webp",
			contentType: "image/webp",
		});
		await client.update(schema.libraries).set({ imageId: "library-image" }).where(eq(schema.libraries.id, libraryId));

		await deleteWithDependents(createLibraryStatsCaches(), libraryId);

		expect(await client.select({ id: schema.images.id }).from(schema.images)).toEqual([]);
	});

	test("resumes an interrupted delete without repeating a page's file cleanup", async () => {
		const client = db.client();
		const { mediaIds, libraryId } = await seedMedia(client, 4);
		await client.insert(schema.scanState).values({
			id: "scan-1",
			libraryId,
			pathsSignature: "/media",
			newFilePaths: [],
			changedMediaFileIds: [],
		});

		await seedStatsBaseline(client);

		const interruption = new Error("interrupted after the first page");
		await expect(
			deleteWithDependents(createLibraryStatsCaches(), libraryId, {
				pageSize: 2,
				onPageCleanup: () => {
					throw interruption;
				},
			}),
		).rejects.toBe(interruption);

		const [marker] = await client
			.select()
			.from(schema.libraryDeleteOperations)
			.where(eq(schema.libraryDeleteOperations.libraryId, libraryId));
		expect(marker?.cursor).toBe(mediaIds[1]);
		expect(marker?.state).toBe("deleting");
		expect(marker?.processedPages).toBe(1);
		expect(marker?.candidateMetadataIds).toEqual(["movie-0", "movie-1"]);
		expect(marker?.pendingCleanup?.artifactStorageKeys).toEqual(["artifact-storage-0", "artifact-storage-1"]);
		expect(await countLibraryMedia(client, libraryId)).toBe(2);

		const cleanedKeys: string[] = [];
		const cleanedSubtitleIds: string[] = [];
		const result = await deleteWithDependents(createLibraryStatsCaches(), libraryId, {
			pageSize: 2,
			onPageCleanup: (plan) => {
				cleanedKeys.push(...plan.artifactStorageKeys);
				cleanedSubtitleIds.push(...plan.subtitleIds);
			},
		});

		expect(result.mediaFiles).toBe(4);
		expect(cleanedKeys).toEqual(["artifact-storage-0", "artifact-storage-1", "artifact-storage-2", "artifact-storage-3"]);
		expect(cleanedSubtitleIds).toEqual(["subtitle-0", "subtitle-1", "subtitle-2", "subtitle-3"]);
		expect(await countLibraryMedia(client, libraryId)).toBe(0);
		expect(await client.select({ id: schema.libraries.id }).from(schema.libraries).where(eq(schema.libraries.id, libraryId))).toEqual([]);
		expect(
			await client.select({ id: schema.scanState.id }).from(schema.scanState).where(eq(schema.scanState.libraryId, libraryId)),
		).toEqual([]);
		expect(
			await client.select().from(schema.libraryDeleteOperations).where(eq(schema.libraryDeleteOperations.libraryId, libraryId)),
		).toEqual([]);
		expect(await client.select().from(schema.libraryMediaStats).where(eq(schema.libraryMediaStats.libraryId, libraryId))).toEqual([]);
		expect(await client.select().from(schema.libraryMediaStats)).toEqual([
			{ libraryId: "other-lib", fileCount: 1, totalSize: 500, movieCount: 1, episodeCount: 0, qualityCount: 0 },
		]);
		expect(await client.select().from(schema.catalogMediaStats)).toEqual([
			{ id: 1, fileCount: 1, totalSize: 500, movieCount: 1, episodeCount: 0, qualityCount: 0 },
		]);
	});
});
