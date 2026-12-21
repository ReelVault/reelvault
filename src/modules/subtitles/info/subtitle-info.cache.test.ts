import { afterEach, describe, expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { subtitleContentCache } from "@/modules/subtitles/content/subtitle-content.cache";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { subtitlesRepository } from "@/repositories/subtitles/subtitles.repository";

import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { forgetSubtitleInfo, SubtitleInfoCache, subtitleInfoCache } from "./subtitle-info.cache";

const db = useTestDatabase();

afterEach(async () => {
	for (const id of ["sub-1", "sub-2", "sub-other"]) {
		await subtitleInfoCache.invalidateAndWait(id);
		subtitleContentCache.invalidate(id);
	}
});

/** One embedded and one external subtitle on a movie file, read back through the real repositories. */
async function seedSubtitles(): Promise<string> {
	const client = db.client();
	const mediaFileId = await insertMovieMediaFile(client, "/media/movie.mkv", "meta-1");
	await client.insert(schema.subtitles).values([
		{
			id: "sub-1",
			mediaFileId,
			language: "eng",
			format: "subrip",
			type: "embedded",
			streamIndex: 2,
			createdAt: new Date(1_700_000_000_000),
			updatedAt: new Date(1_700_000_000_000),
		},
		{
			id: "sub-2",
			mediaFileId,
			language: "pol",
			format: "srt",
			type: "external",
			filePath: "/subs/movie.pl.srt",
			createdAt: new Date(1_700_000_000_000),
			updatedAt: new Date(1_700_000_000_000),
		},
	]);

	return mediaFileId;
}

describe("SubtitleInfoCache", () => {
	test("loads embedded info together with the media file path", async () => {
		const mediaFileId = await seedSubtitles();

		expect(await new SubtitleInfoCache().getOrSet("sub-1")).toEqual({
			type: "embedded",
			mediaFileId,
			streamIndex: 2,
			format: "subrip",
			filePath: null,
			mediaFilePath: "/media/movie.mkv",
			revision: 1_700_000_000_000,
		});
	});

	test("loads external info with its stored file and the video beside which a sidecar lives", async () => {
		await seedSubtitles();

		const info = await new SubtitleInfoCache().getOrSet("sub-2");

		expect(info).toMatchObject({ type: "external", format: "srt", filePath: "/subs/movie.pl.srt", mediaFilePath: "/media/movie.mkv" });
	});

	test("throws not found for a missing subtitle", async () => {
		await seedSubtitles();

		await expect(new SubtitleInfoCache().getOrSet("missing")).rejects.toMatchObject({
			category: "not_found",
			code: "entity.not_found",
			params: { entityType: "Subtitle", entityId: "missing" },
		});
	});

	test("throws not found when the media file for an embedded subtitle disappears before its path is read", async () => {
		const mediaFileId = await seedSubtitles();
		// The second read is injected as a miss: the row can vanish between the two reads, which the foreign-key cascade does not cover.
		const cache = new SubtitleInfoCache({
			findSubtitle: (id) => subtitlesRepository.findByPrimaryId({ primaryId: id }),
			findMediaFilePath: () => Promise.resolve(null),
		});

		await expect(cache.getOrSet("sub-1")).rejects.toMatchObject({
			category: "not_found",
			code: "entity.not_found",
			params: { entityType: "Media file", entityId: mediaFileId },
		});
	});

	test("serves repeated reads from the cache until the subtitle is invalidated", async () => {
		await seedSubtitles();
		const cache = new SubtitleInfoCache();

		expect((await cache.getOrSet("sub-2")).format).toBe("srt");

		await db.client().update(schema.subtitles).set({ format: "vtt" }).where(eq(schema.subtitles.id, "sub-2"));
		expect((await cache.getOrSet("sub-2")).format).toBe("srt");

		await cache.invalidateAndWait("sub-2");
		expect((await cache.getOrSet("sub-2")).format).toBe("vtt");
	});

	test("returns no cached info before a subtitle is loaded", async () => {
		await seedSubtitles();

		expect(new SubtitleInfoCache().getCached("sub-1")).toBeNull();
	});

	test("returns the loaded info without reading the changed row again", async () => {
		await seedSubtitles();
		const cache = new SubtitleInfoCache();
		await cache.getOrSet("sub-2");
		await db.client().update(schema.subtitles).set({ format: "vtt" }).where(eq(schema.subtitles.id, "sub-2"));

		expect(cache.getCached("sub-2")?.format).toBe("srt");
	});

	test("returns no cached info after invalidation", async () => {
		await seedSubtitles();
		const cache = new SubtitleInfoCache();
		await cache.getOrSet("sub-2");
		await cache.invalidateAndWait("sub-2");

		expect(cache.getCached("sub-2")).toBeNull();
	});
});

describe("SubtitleInfoCache invalidation", () => {
	test("the next read after a media file path update and forgetSubtitleInfo uses the new path", async () => {
		const mediaFileId = await seedSubtitles();
		expect((await subtitleInfoCache.getOrSet("sub-1")).mediaFilePath).toBe("/media/movie.mkv");
		expect((await subtitleInfoCache.getOrSet("sub-2")).mediaFilePath).toBe("/media/movie.mkv");

		await mediaRepository.updatePaths(mediaFileId, "/media/moved/movie.mkv", "movie.mkv");
		await forgetSubtitleInfo(mediaFileId);

		expect((await subtitleInfoCache.getOrSet("sub-1")).mediaFilePath).toBe("/media/moved/movie.mkv");
		expect((await subtitleInfoCache.getOrSet("sub-2")).mediaFilePath).toBe("/media/moved/movie.mkv");
	});

	test("forgetSubtitleInfo for another media file leaves this file's cached info in place", async () => {
		await seedSubtitles();
		const otherMediaFileId = await insertMovieMediaFile(db.client(), "/media/other.mkv", "meta-other");
		await db
			.client()
			.insert(schema.subtitles)
			.values({
				id: "sub-other",
				mediaFileId: otherMediaFileId,
				language: "fra",
				format: "subrip",
				type: "embedded",
				streamIndex: 1,
				createdAt: new Date(1_700_000_000_000),
				updatedAt: new Date(1_700_000_000_000),
			});
		await subtitleInfoCache.getOrSet("sub-1");
		await subtitleInfoCache.getOrSet("sub-other");

		await forgetSubtitleInfo(otherMediaFileId);

		expect(subtitleInfoCache.getCached("sub-1")?.mediaFilePath).toBe("/media/movie.mkv");
		expect(subtitleInfoCache.getCached("sub-other")).toBeNull();
	});

	test("forgetSubtitleInfo on a media file without subtitles leaves a missing subtitle missing", async () => {
		const mediaFileId = await insertMovieMediaFile(db.client(), "/media/lonely.mkv", "meta-lonely");

		await forgetSubtitleInfo(mediaFileId);

		await expect(subtitleInfoCache.getOrSet("sub-missing")).rejects.toMatchObject({
			category: "not_found",
			code: "entity.not_found",
			params: { entityType: "Subtitle", entityId: "sub-missing" },
		});
	});

	test("invalidateAndWait drops a value cached by a load that raced the invalidation", async () => {
		await seedSubtitles();
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let delayed = true;
		const cache = new SubtitleInfoCache({
			findSubtitle: async (id) => {
				if (delayed) {
					delayed = false;
					await gate;
				}

				return await subtitlesRepository.findByPrimaryId({ primaryId: id });
			},
			findMediaFilePath: async () => null,
		});

		const load = cache.getOrSet("sub-2");
		const invalidation = cache.invalidateAndWait("sub-2");
		release();
		await load;
		await invalidation;

		await db.client().update(schema.subtitles).set({ format: "vtt" }).where(eq(schema.subtitles.id, "sub-2"));

		expect((await cache.getOrSet("sub-2")).format).toBe("vtt");
	});
});
