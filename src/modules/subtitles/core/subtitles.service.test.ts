import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { eq } from "drizzle-orm";

import { serverConfig } from "@/config/server/server.config";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { clearCountCache } from "@/integrations/drizzle-orm/query/table-access/row-count.cache";
import { subtitleContentCache } from "@/modules/subtitles/content/subtitle-content.cache";
import { subtitleExtractorService } from "@/modules/subtitles/extract/subtitle-extractor.service";
import { subtitleVttPath } from "@/modules/subtitles/files/subtitle-path.utils";
import { subtitleVttPathFor } from "@/modules/subtitles/files/subtitle-storage.utils";
import { subtitleInfoCache } from "@/modules/subtitles/info/subtitle-info.cache";
import { subtitleProviderService } from "@/plugins/capabilities/subtitle-provider.service";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { subtitlesRepository } from "@/repositories/subtitles/subtitles.repository";
import { createDirectory } from "@/utils/filesystem/directory.utils";
import { deleteFile } from "@/utils/filesystem/file.utils";

import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../../tests/helpers/wait.helper";
import { subtitlesService } from "./subtitles.service";

const db = useTestDatabase();
const stubs: Array<{ restore(): void }> = [];

beforeEach(() => {
	clearCountCache();
});

afterEach(async () => {
	for (const stub of stubs.splice(0)) stub.restore();
	await subtitleInfoCache.invalidateAndWait("sub-1");
	subtitleContentCache.invalidate("sub-1");
	await deleteFile(subtitleVttPathFor("global", "/media/movie.mkv", "sub-1"));
	await deleteFile(subtitleVttPathFor("global", "/media/other.mkv", "sub-1"));
});

async function seedMovie(): Promise<string> {
	const mediaFileId = await insertMovieMediaFile(db.client(), "/media/movie.mkv", "meta-1");
	await ensureMediaRoot(mediaFileId);
	return mediaFileId;
}

async function ensureMediaRoot(mediaFileId: string): Promise<void> {
	const [row] = await db
		.client()
		.select({ libraryId: schema.mediaFiles.libraryId })
		.from(schema.mediaFiles)
		.where(eq(schema.mediaFiles.id, mediaFileId));
	if (!row) throw new Error("Expected a media file row");
	await db
		.client()
		.insert(schema.libraryPaths)
		.values({ libraryId: row.libraryId, stableKey: "subtitle-test-media-root", path: "/media" })
		.onConflictDoNothing();
}

/** ffmpeg is the process boundary: the fake names the track it was asked to extract. */
function stubExtraction(): void {
	stubs.push(
		stubMethod(subtitleExtractorService, "extractToVtt", (id: string, mediaFilePath: string, streamIndex: number | null | undefined) =>
			Promise.resolve({
				contentType: "text/vtt",
				file: new Blob([`WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nextracted:${id}:${mediaFilePath}:${streamIndex}\n`]),
			}),
		),
	);
}

/** One embedded subtitle of /media/movie.mkv with its extracted VTT already cached. */
async function seedEmbeddedWithCachedVtt(): Promise<string> {
	const mediaFileId = await seedMovie();
	await db
		.client()
		.insert(schema.subtitles)
		.values({ id: "sub-1", mediaFileId, language: "eng", label: "Old label", format: "subrip", type: "embedded", streamIndex: 2 });
	const cachePath = subtitleVttPathFor("global", "/media/movie.mkv", "sub-1");
	await createDirectory(dirname(cachePath));
	await Bun.write(cachePath, "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nkept cues\n");

	return cachePath;
}

test("getAll returns the stored subtitles as the public contract", async () => {
	const mediaFileId = await seedMovie();
	await db.client().insert(schema.subtitles).values({
		id: "sub-1",
		mediaFileId,
		language: "pl",
		label: "Polski",
		format: "vtt",
		type: "external",
		filePath: "/data/subtitles/movie.pl.vtt",
		isDefault: true,
	});

	const result = await subtitlesService.getAll();

	expect(result.total).toBe(1);
	expect(result.data).toMatchObject([
		{ id: "sub-1", mediaFileId, language: "pl", label: "Polski", format: "vtt", type: "external", streamIndex: null, isDefault: true },
	]);
});

test("getByMediaFileId returns only the subtitles of that media file", async () => {
	const client = db.client();
	const fileA = await insertMovieMediaFile(client, "/media/a.mkv", "meta-a");
	const fileB = await insertMovieMediaFile(client, "/media/b.mkv", "meta-b");
	await client.insert(schema.subtitles).values([
		{ id: "sub-1", mediaFileId: fileA, language: "eng", format: "subrip", type: "embedded", streamIndex: 2 },
		{ id: "sub-2", mediaFileId: fileB, language: "pol", format: "subrip", type: "embedded", streamIndex: 2 },
	]);

	const result = await subtitlesService.getByMediaFileId(fileB);

	expect(result).toMatchObject([{ id: "sub-2", mediaFileId: fileB }]);
});

test("getById throws not found for a missing subtitle", async () => {
	await expect(subtitlesService.getById("missing")).rejects.toMatchObject({
		category: "not_found",
		code: "entity.not_found",
		params: { entityType: "Subtitle", entityId: "missing" },
	});
});

test("getSubtitleMediaFileId returns the stored media file id when nothing is cached", async () => {
	const mediaFileId = await seedMovie();
	await db
		.client()
		.insert(schema.subtitles)
		.values({ id: "sub-1", mediaFileId, language: "eng", format: "subrip", type: "embedded", streamIndex: 2 });

	expect(await subtitlesService.getSubtitleMediaFileId("sub-1")).toBe(mediaFileId);
});

test("getSubtitleMediaFileId returns the cached media file id without reading the changed row", async () => {
	const mediaFileId = await seedMovie();
	const otherMediaFileId = await insertMovieMediaFile(db.client(), "/media/other.mkv", "meta-other");
	await db
		.client()
		.insert(schema.subtitles)
		.values({ id: "sub-1", mediaFileId, language: "eng", format: "subrip", type: "embedded", streamIndex: 2 });
	await subtitleInfoCache.getOrSet("sub-1");
	await db.client().update(schema.subtitles).set({ mediaFileId: otherMediaFileId }).where(eq(schema.subtitles.id, "sub-1"));

	expect(await subtitlesService.getSubtitleMediaFileId("sub-1")).toBe(mediaFileId);
});

test("getSubtitleMediaFileId throws not found for a missing subtitle", async () => {
	await expect(subtitlesService.getSubtitleMediaFileId("missing")).rejects.toMatchObject({
		category: "not_found",
		code: "entity.not_found",
		params: { entityType: "Subtitle", entityId: "missing" },
	});
});

test("a cold media-file lookup and content read read the subtitle row once", async () => {
	stubExtraction();
	const mediaFileId = await seedMovie();
	await db
		.client()
		.insert(schema.subtitles)
		.values({ id: "sub-1", mediaFileId, language: "eng", format: "subrip", type: "embedded", streamIndex: 2 });
	const findByPrimaryId = subtitlesRepository.findByPrimaryId.bind(subtitlesRepository);
	const rowReads = stubMethod(subtitlesRepository, "findByPrimaryId", (params: Parameters<typeof findByPrimaryId>[0]) =>
		findByPrimaryId(params),
	);
	stubs.push(rowReads);

	expect(await subtitlesService.getSubtitleMediaFileId("sub-1")).toBe(mediaFileId);
	const content = await subtitlesService.getContent("sub-1");

	expect(await content.file.text()).toBe("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nextracted:sub-1:/media/movie.mkv:2\n");
	expect(rowReads.calls).toHaveLength(1);
});

test("getSubtitleMediaFileId returns the stored media file id when the embedded media file is gone", async () => {
	const mediaFileId = await seedMovie();
	await db
		.client()
		.insert(schema.subtitles)
		.values({ id: "sub-1", mediaFileId, language: "eng", format: "subrip", type: "embedded", streamIndex: 2 });
	stubs.push(stubMethod(mediaRepository, "findForSubtitleExtraction", () => Promise.resolve(null)));

	expect(await subtitlesService.getSubtitleMediaFileId("sub-1")).toBe(mediaFileId);
});

test("getContent throws not found for the missing media file of an embedded track", async () => {
	const mediaFileId = await seedMovie();
	await db
		.client()
		.insert(schema.subtitles)
		.values({ id: "sub-1", mediaFileId, language: "eng", format: "subrip", type: "embedded", streamIndex: 2 });
	stubs.push(stubMethod(mediaRepository, "findForSubtitleExtraction", () => Promise.resolve(null)));

	await expect(subtitlesService.getContent("sub-1")).rejects.toMatchObject({
		category: "not_found",
		code: "entity.not_found",
		params: { entityType: "Media file", entityId: mediaFileId },
	});
});

test("getSubtitleMediaFileId throws not found after the subtitle is deleted through the service", async () => {
	const mediaFileId = await seedMovie();
	await db
		.client()
		.insert(schema.subtitles)
		.values({ id: "sub-1", mediaFileId, language: "eng", format: "subrip", type: "embedded", streamIndex: 2 });
	await subtitleInfoCache.getOrSet("sub-1");

	await subtitlesService.delete("sub-1");

	await expect(subtitlesService.getSubtitleMediaFileId("sub-1")).rejects.toMatchObject({
		category: "not_found",
		code: "entity.not_found",
		params: { entityType: "Subtitle", entityId: "sub-1" },
	});
});

test("create resolves an embedded subtitle type from the stream index", async () => {
	const mediaFileId = await seedMovie();

	const created = await subtitlesService.create({ mediaFileId, streamIndex: 3, language: "pl", format: "subrip" });

	expect(created).toMatchObject({ mediaFileId, type: "embedded", streamIndex: 3, format: "subrip", language: "pl" });
});

test("update drops the cached content info, so the next read sees the stored format", async () => {
	const mediaFileId = await seedMovie();
	await db
		.client()
		.insert(schema.subtitles)
		.values({ id: "sub-1", mediaFileId, language: "eng", format: "subrip", type: "embedded", streamIndex: 2 });
	expect((await subtitleInfoCache.getOrSet("sub-1")).format).toBe("subrip");
	await db.client().update(schema.subtitles).set({ format: "vtt" }).where(eq(schema.subtitles.id, "sub-1"));
	expect((await subtitleInfoCache.getOrSet("sub-1")).format).toBe("subrip");

	const updated = await subtitlesService.update("sub-1", { language: "en" });

	expect(updated).toMatchObject({ id: "sub-1", language: "en", format: "vtt" });
	expect((await subtitleInfoCache.getOrSet("sub-1")).format).toBe("vtt");
});

test("update that replaces the source deletes the previous external file", async () => {
	const mediaFileId = await seedMovie();
	await createDirectory(serverConfig.paths.subtitles);
	const oldPath = join(serverConfig.paths.subtitles, "replaced-old.vtt");
	await Bun.write(oldPath, "WEBVTT\n");
	await db
		.client()
		.insert(schema.subtitles)
		.values({ id: "sub-1", mediaFileId, language: "pl", format: "vtt", type: "external", filePath: oldPath });

	await subtitlesService.update("sub-1", { sourcePath: join(serverConfig.paths.subtitles, "replaced-new.vtt") });

	expect(await Bun.file(oldPath).exists()).toBeFalse();
});

test("create refuses a subtitle sourcePath outside the managed folder and video sidecar", async () => {
	const mediaFileId = await seedMovie();
	const outside = join(tmpdir(), `rv-subtitle-outside-${crypto.randomUUID()}.srt`);
	await Bun.write(outside, "1\n00:00:01,000 --> 00:00:02,000\nOutside\n");
	try {
		await expect(subtitlesService.create({ mediaFileId, language: "pl", format: "srt", sourcePath: outside })).rejects.toMatchObject({
			category: "validation",
			code: "subtitle.source_invalid",
		});
	} finally {
		await deleteFile(outside);
	}
});

test("create accepts a text sidecar beside a library video and refuses one with the wrong extension or content", async () => {
	const libraryRoot = await mkdtemp(join(tmpdir(), "rv-subtitle-source-"));
	try {
		const mediaPath = join(libraryRoot, "movie.mkv");
		await Bun.write(mediaPath, "video");
		const mediaFileId = await insertMovieMediaFile(db.client(), mediaPath, "sidecar-source-movie");
		const [movie] = await db
			.client()
			.select({ libraryId: schema.mediaFiles.libraryId })
			.from(schema.mediaFiles)
			.where(eq(schema.mediaFiles.id, mediaFileId));
		if (!movie) throw new Error("Expected a media file row");
		await db
			.client()
			.insert(schema.libraryPaths)
			.values({ libraryId: movie.libraryId, stableKey: `sidecar-source-root-${crypto.randomUUID()}`, path: libraryRoot });

		const wrongExtension = join(libraryRoot, "movie.pl.txt");
		await Bun.write(wrongExtension, "1\n00:00:01,000 --> 00:00:02,000\nHello\n");
		await expect(subtitlesService.create({ mediaFileId, language: "pl", format: "srt", sourcePath: wrongExtension })).rejects.toMatchObject(
			{ category: "validation", code: "subtitle.source_invalid" },
		);

		const wrongContent = join(libraryRoot, "movie.pl.srt");
		await Bun.write(wrongContent, "<html><body>not a subtitle</body></html>");
		await expect(subtitlesService.create({ mediaFileId, language: "pl", format: "srt", sourcePath: wrongContent })).rejects.toMatchObject({
			category: "validation",
			code: "subtitle.source_invalid",
		});

		await Bun.write(wrongContent, "1\n00:00:01,000 --> 00:00:02,000\nHello\n");
		const created = await subtitlesService.create({ mediaFileId, language: "pl", format: "srt", sourcePath: wrongContent });

		expect(created).toMatchObject({ mediaFileId, type: "external", language: "pl", format: "srt" });
	} finally {
		await rm(libraryRoot, { recursive: true, force: true });
	}
});

test("update refuses a sourcePath outside managed storage and leaves the stored path unchanged", async () => {
	const mediaFileId = await seedMovie();
	await createDirectory(serverConfig.paths.subtitles);
	const keptPath = join(serverConfig.paths.subtitles, "update-kept.vtt");
	await Bun.write(keptPath, "WEBVTT\n");
	await db
		.client()
		.insert(schema.subtitles)
		.values({ id: "sub-1", mediaFileId, language: "pl", format: "vtt", type: "external", filePath: keptPath });
	const outside = join(tmpdir(), `rv-subtitle-update-outside-${crypto.randomUUID()}.vtt`);
	await Bun.write(outside, "WEBVTT\n");
	try {
		await expect(subtitlesService.update("sub-1", { sourcePath: outside })).rejects.toMatchObject({
			category: "validation",
			code: "subtitle.source_invalid",
		});
		const rows = await db.client().select({ filePath: schema.subtitles.filePath }).from(schema.subtitles);
		expect(rows).toEqual([{ filePath: keptPath }]);
	} finally {
		await deleteFile(outside);
	}
});

test("getContent resolves an embedded track through the info cache and extraction", async () => {
	stubExtraction();
	const mediaFileId = await seedMovie();
	await db
		.client()
		.insert(schema.subtitles)
		.values({ id: "sub-1", mediaFileId, language: "eng", format: "subrip", type: "embedded", streamIndex: 2 });

	const content = await subtitlesService.getContent("sub-1");

	expect(content.contentType).toBe("text/vtt");
	expect(await content.file.text()).toBe("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nextracted:sub-1:/media/movie.mkv:2\n");
});

test("repeated content reads reuse the extracted payload for one row revision", async () => {
	let extractions = 0;
	stubs.push(
		stubMethod(subtitleExtractorService, "extractToVtt", () => {
			extractions++;

			return Promise.resolve({ contentType: "text/vtt", file: new Blob([`WEBVTT\nextract-${extractions}\n`]) });
		}),
	);
	const mediaFileId = await seedMovie();
	await db
		.client()
		.insert(schema.subtitles)
		.values({ id: "sub-1", mediaFileId, language: "eng", format: "subrip", type: "embedded", streamIndex: 2 });

	const first = await subtitlesService.getContent("sub-1");
	const second = await subtitlesService.getContent("sub-1");

	expect(await first.file.text()).toBe("WEBVTT\nextract-1\n");
	expect(await second.file.text()).toBe("WEBVTT\nextract-1\n");
	expect(extractions).toBe(1);
});

test("one caller's disconnect does not fail a concurrent content read of the same track", async () => {
	const mediaFileId = await seedMovie();
	await db
		.client()
		.insert(schema.subtitles)
		.values({ id: "sub-1", mediaFileId, language: "eng", format: "subrip", type: "embedded", streamIndex: 2 });
	const firstCaller = new AbortController();
	let capturedSignal: AbortSignal | undefined;
	let extractionEntered = false;
	let releaseExtraction: (() => void) | undefined;
	stubs.push(
		stubMethod(
			subtitleExtractorService,
			"extractToVtt",
			async (_id: string, _mediaFilePath: string, _streamIndex: number | null | undefined, signal?: AbortSignal) => {
				capturedSignal = signal;
				extractionEntered = true;
				// Like the real extraction, an aborted signal ends the run instead of producing cues.
				await new Promise<void>((resolve, reject) => {
					releaseExtraction = resolve;
					signal?.addEventListener("abort", () => reject(new Error("extraction aborted")), { once: true });
				});

				return { contentType: "text/vtt", file: new Blob(["WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nshared cues\n"]) };
			},
		),
	);

	const firstRead = subtitlesService.getContent("sub-1", firstCaller.signal);
	const secondRead = subtitlesService.getContent("sub-1");
	await waitFor(() => extractionEntered);
	firstCaller.abort();
	releaseExtraction?.();
	const second = await secondRead;
	const first = await firstRead;

	expect(await second.file.text()).toBe("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nshared cues\n");
	expect(await first.file.text()).toBe("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nshared cues\n");
	expect(capturedSignal).toBeUndefined();
});

test("a changed row revision replaces the cached payload even without an explicit content invalidation", async () => {
	let extractions = 0;
	stubs.push(
		stubMethod(subtitleExtractorService, "extractToVtt", () => {
			extractions++;

			return Promise.resolve({ contentType: "text/vtt", file: new Blob([`WEBVTT\nextract-${extractions}\n`]) });
		}),
	);
	const mediaFileId = await seedMovie();
	await db
		.client()
		.insert(schema.subtitles)
		.values({ id: "sub-1", mediaFileId, language: "eng", format: "subrip", type: "embedded", streamIndex: 2 });

	expect(await (await subtitlesService.getContent("sub-1")).file.text()).toBe("WEBVTT\nextract-1\n");
	await db
		.client()
		.update(schema.subtitles)
		.set({ language: "de", updatedAt: new Date(1_800_000_000_000) })
		.where(eq(schema.subtitles.id, "sub-1"));
	await subtitleInfoCache.invalidateAndWait("sub-1");

	expect(await (await subtitlesService.getContent("sub-1")).file.text()).toBe("WEBVTT\nextract-2\n");
	expect(extractions).toBe(2);
});

test("delete drops the cached payload so the subtitle cannot be served afterwards", async () => {
	stubExtraction();
	const mediaFileId = await seedMovie();
	await db
		.client()
		.insert(schema.subtitles)
		.values({ id: "sub-1", mediaFileId, language: "eng", format: "subrip", type: "embedded", streamIndex: 2 });
	await subtitlesService.getContent("sub-1");

	await subtitlesService.delete("sub-1");

	await expect(subtitlesService.getContent("sub-1")).rejects.toMatchObject({ category: "not_found", code: "entity.not_found" });
});

test("delete removes the row and its extracted VTT cache", async () => {
	const mediaFileId = await seedMovie();
	await db
		.client()
		.insert(schema.subtitles)
		.values({ id: "sub-1", mediaFileId, language: "pl", format: "vtt", type: "external", filePath: "/data/subtitles/movie.pl.vtt" });
	await createDirectory(serverConfig.paths.subtitles);
	const vttPath = subtitleVttPath(serverConfig.paths.subtitles, "sub-1");
	await Bun.write(vttPath, "WEBVTT\n");

	await expect(subtitlesService.delete("sub-1")).resolves.toEqual({ success: true });

	expect(await db.client().select({ id: schema.subtitles.id }).from(schema.subtitles)).toEqual([]);
	expect(await Bun.file(vttPath).exists()).toBeFalse();
});

test("updating a stream index drops the path-keyed VTT so the next extraction rewrites it", async () => {
	const mediaFileId = await seedMovie();
	const mediaFilePath = "/media/movie.mkv";
	await db
		.client()
		.insert(schema.subtitles)
		.values({ id: "sub-1", mediaFileId, language: "eng", format: "subrip", type: "embedded", streamIndex: 2 });
	const cachePath = subtitleVttPathFor("global", mediaFilePath, "sub-1");
	await createDirectory(dirname(cachePath));
	await Bun.write(cachePath, "WEBVTT\nstale\n");

	await subtitlesService.update("sub-1", { streamIndex: 3 });

	expect(await Bun.file(cachePath).exists()).toBeFalse();
	let extractedStreamIndex: number | null | undefined;
	stubs.push(
		stubMethod(
			subtitleExtractorService,
			"extractToVtt",
			async (_id: string, _mediaFilePath: string, streamIndex: number | null | undefined) => {
				extractedStreamIndex = streamIndex;
				await createDirectory(dirname(cachePath));
				await Bun.write(cachePath, `WEBVTT\nfresh:${streamIndex}\n`);

				return { contentType: "text/vtt", file: Bun.file(cachePath) };
			},
		),
	);

	const content = await subtitlesService.getContent("sub-1");

	expect(await content.file.text()).toBe("WEBVTT\nfresh:3\n");
	expect(extractedStreamIndex).toBe(3);
});

test("a label-only update keeps the extracted VTT", async () => {
	const cachePath = await seedEmbeddedWithCachedVtt();

	const updated = await subtitlesService.update("sub-1", { label: "New label" });

	expect(updated.label).toBe("New label");
	expect(await Bun.file(cachePath).exists()).toBeTrue();
	expect(await Bun.file(cachePath).text()).toBe("WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nkept cues\n");
});

test("a language-only update keeps the extracted VTT", async () => {
	const cachePath = await seedEmbeddedWithCachedVtt();

	const updated = await subtitlesService.update("sub-1", { language: "deu" });

	expect(updated.language).toBe("deu");
	expect(await Bun.file(cachePath).exists()).toBeTrue();
});

test("a flags-only update keeps the extracted VTT", async () => {
	const cachePath = await seedEmbeddedWithCachedVtt();

	const updated = await subtitlesService.update("sub-1", { isDefault: true, isForced: true, isHearingImpaired: true });

	expect(updated.isDefault).toBeTrue();
	expect(updated.isForced).toBeTrue();
	expect(updated.isHearingImpaired).toBeTrue();
	expect(await Bun.file(cachePath).exists()).toBeTrue();
});

test("a format-only update keeps the extracted VTT", async () => {
	const cachePath = await seedEmbeddedWithCachedVtt();

	const updated = await subtitlesService.update("sub-1", { format: "ass" });

	expect(updated.format).toBe("ass");
	expect(await Bun.file(cachePath).exists()).toBeTrue();
});

test("a bitmap format update refuses the next serve instead of serving the kept VTT", async () => {
	const cachePath = await seedEmbeddedWithCachedVtt();
	await subtitlesService.update("sub-1", { format: "pgs" });

	await expect(subtitlesService.getContent("sub-1")).rejects.toMatchObject({ category: "validation", code: "subtitle.bitmap_unsupported" });
	expect(await Bun.file(cachePath).exists()).toBeTrue();
});

test("a media-file change drops the extracted VTT of the previous file", async () => {
	const cachePath = await seedEmbeddedWithCachedVtt();
	const otherMediaFileId = await insertMovieMediaFile(db.client(), "/media/other.mkv", "meta-other");

	const updated = await subtitlesService.update("sub-1", { mediaFileId: otherMediaFileId });

	expect(updated.mediaFileId).toBe(otherMediaFileId);
	expect(await Bun.file(cachePath).exists()).toBeFalse();
});

test("a source-path change drops the VTT and deletes the replaced external file", async () => {
	const mediaFileId = await seedMovie();
	await createDirectory(serverConfig.paths.subtitles);
	const oldPath = join(serverConfig.paths.subtitles, "kept-old.vtt");
	await Bun.write(oldPath, "WEBVTT\nold\n");
	await db
		.client()
		.insert(schema.subtitles)
		.values({ id: "sub-1", mediaFileId, language: "eng", format: "vtt", type: "external", filePath: oldPath });
	const cachePath = subtitleVttPathFor("global", "/media/movie.mkv", "sub-1");
	await createDirectory(dirname(cachePath));
	await Bun.write(cachePath, "WEBVTT\nstale\n");

	await subtitlesService.update("sub-1", { sourcePath: join(serverConfig.paths.subtitles, "kept-new.vtt") });

	expect(await Bun.file(cachePath).exists()).toBeFalse();
	expect(await Bun.file(oldPath).exists()).toBeFalse();
});

test("updating a missing subtitle refuses and leaves its VTT untouched", async () => {
	const cachePath = await seedEmbeddedWithCachedVtt();
	await db.client().delete(schema.subtitles).where(eq(schema.subtitles.id, "sub-1"));

	await expect(subtitlesService.update("sub-1", { label: "New label" })).rejects.toMatchObject({
		category: "not_found",
		code: "entity.not_found",
		params: { entityType: "Subtitle", entityId: "sub-1" },
	});
	expect(await Bun.file(cachePath).exists()).toBeTrue();
});

test("deleting an embedded subtitle removes its path-keyed VTT", async () => {
	const mediaFileId = await seedMovie();
	await db
		.client()
		.insert(schema.subtitles)
		.values({ id: "sub-1", mediaFileId, language: "eng", format: "subrip", type: "embedded", streamIndex: 2 });
	const cachePath = subtitleVttPathFor("global", "/media/movie.mkv", "sub-1");
	await createDirectory(dirname(cachePath));
	await Bun.write(cachePath, "WEBVTT\n");

	await subtitlesService.delete("sub-1");

	expect(await Bun.file(cachePath).exists()).toBeFalse();
});

test("deleting an embedded subtitle removes its sidecar VTT next to the video", async () => {
	const libraryRoot = await mkdtemp(join(tmpdir(), "rv-subtitle-sidecar-"));
	try {
		const mediaFilePath = join(libraryRoot, "Movie (2020)", "movie.mkv");
		const mediaFileId = await insertMovieMediaFile(db.client(), mediaFilePath, "sidecar-delete-movie");
		await db
			.client()
			.insert(schema.subtitles)
			.values({ id: "sub-sidecar", mediaFileId, language: "eng", format: "subrip", type: "embedded", streamIndex: 2 });
		const sidecarPath = subtitleVttPathFor("sidecar", mediaFilePath, "sub-sidecar");
		await createDirectory(dirname(sidecarPath));
		await Bun.write(sidecarPath, "WEBVTT\n");

		await subtitlesService.delete("sub-sidecar");

		expect(await Bun.file(sidecarPath).exists()).toBeFalse();
	} finally {
		await rm(libraryRoot, { recursive: true, force: true });
	}
});

test("delete throws not found when the row is gone", async () => {
	await expect(subtitlesService.delete("sub-1")).rejects.toMatchObject({
		category: "not_found",
		code: "entity.not_found",
		params: { entityType: "Subtitle", entityId: "sub-1" },
	});
});

test("downloadFromProvider returns the downloaded subtitle as the public contract", async () => {
	const mediaFileId = await seedMovie();
	await db
		.client()
		.insert(schema.subtitles)
		.values({ id: "sub-1", mediaFileId, language: "pl", format: "vtt", type: "external", filePath: "/data/subtitles/movie.pl.vtt" });
	stubs.push(stubMethod(subtitleProviderService, "download", () => Promise.resolve("sub-1")));

	const result = await subtitlesService.downloadFromProvider({ mediaFileId, providerId: "provider-1", resultId: "p-sub-1" });

	expect(result).toMatchObject({ id: "sub-1", mediaFileId, type: "external", language: "pl" });
});

test("downloadFromProvider throws not found when the download has no subtitle row", async () => {
	stubs.push(stubMethod(subtitleProviderService, "download", () => Promise.resolve("gone")));

	await expect(
		subtitlesService.downloadFromProvider({ mediaFileId: "file-1", providerId: "provider-1", resultId: "p-sub-1" }),
	).rejects.toMatchObject({
		category: "not_found",
		code: "entity.not_found",
	});
});
