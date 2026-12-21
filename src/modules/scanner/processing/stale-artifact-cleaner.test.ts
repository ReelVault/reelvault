import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { PluginEventInput } from "@reelvault/sdk/plugin";
import { eq } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { subtitleVttPathFor } from "@/modules/subtitles/files/subtitle-storage.utils";
import { createDirectory, removeTree } from "@/utils/filesystem/directory.utils";
import { writeFile } from "@/utils/filesystem/file.utils";

import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { StaleArtifactCleaner } from "./stale-artifact.cleaner";

const db = useTestDatabase();
const DEFAULT_IO_CONCURRENCY = 4;

type TestClient = ReturnType<typeof db.client>;

let workDir = "";
let subtitlesRoot = "";
let outsideDir = "";

beforeEach(async () => {
	workDir = await mkdtemp(join(tmpdir(), "reelvault-cleaner-"));
	subtitlesRoot = join(workDir, "subtitles");
	outsideDir = join(workDir, "elsewhere");
	await mkdir(subtitlesRoot);
	await mkdir(outsideDir);
});

afterEach(async () => {
	await removeTree(workDir);
});

/**
 * The real cleaner over the real database and filesystem. The test supplies only
 * the plugin event sink (an external boundary), whether any plugin subscribes
 * to it, the subtitles root (a config path) and the I/O budget (host-dependent).
 */
function createCleaner(
	emitMediaUnavailable: (input: PluginEventInput<"media.file.unavailable">) => Promise<void>,
	ioConcurrency = DEFAULT_IO_CONCURRENCY,
	hasMediaUnavailableSubscribers: () => boolean = () => true,
): StaleArtifactCleaner {
	return new StaleArtifactCleaner({
		getIoConcurrency: () => ioConcurrency,
		subtitlesPath: () => subtitlesRoot,
		hasMediaUnavailableSubscribers,
		emitMediaUnavailable,
	});
}

async function libraryIdOf(client: TestClient, mediaFileId: string): Promise<string> {
	const [row] = await client
		.select({ libraryId: schema.mediaFiles.libraryId })
		.from(schema.mediaFiles)
		.where(eq(schema.mediaFiles.id, mediaFileId));
	if (!row) throw new Error(`Media file ${mediaFileId} was not inserted`);

	return row.libraryId;
}

async function remainingMediaIds(client: TestClient, libraryId: string): Promise<string[]> {
	const rows = await client.select({ id: schema.mediaFiles.id }).from(schema.mediaFiles).where(eq(schema.mediaFiles.libraryId, libraryId));

	return rows.map((row) => row.id).toSorted();
}

describe("StaleArtifactCleaner subtitle files", () => {
	test("deletes the subtitle files of removed media that sit under the subtitles root", async () => {
		const client = db.client();
		const keptId = await insertMovieMediaFile(client, "/media/kept.mkv", "movie-kept");
		const removedId = await insertMovieMediaFile(client, "/media/gone.mkv", "movie-gone");
		const libraryId = await libraryIdOf(client, removedId);
		const externalFile = join(subtitlesRoot, "external.vtt");
		const embeddedFile = join(subtitlesRoot, "sub-embedded.vtt");
		const pathKeyedFile = subtitleVttPathFor("global", "/media/gone.mkv", "sub-embedded", subtitlesRoot);
		await writeFile(externalFile, "WEBVTT\n");
		await writeFile(embeddedFile, "WEBVTT\n");
		await createDirectory(dirname(pathKeyedFile));
		await writeFile(pathKeyedFile, "WEBVTT\n");
		await client.insert(schema.subtitles).values([
			{ id: "sub-external", mediaFileId: removedId, language: "en", format: "vtt", type: "external", filePath: externalFile },
			// An extracted embedded track has no source path; its cached file is named after its id.
			{ id: "sub-embedded", mediaFileId: removedId, language: "fr", format: "vtt", type: "embedded", streamIndex: 2 },
		]);

		await createCleaner(() => Promise.resolve()).cleanup(libraryId, ["/media/gone.mkv"]);

		expect(await remainingMediaIds(client, libraryId)).toEqual([keptId]);
		expect(await Bun.file(externalFile).exists()).toBeFalse();
		expect(await Bun.file(embeddedFile).exists()).toBeFalse();
		expect(await Bun.file(pathKeyedFile).exists()).toBeFalse();
	});

	test("deletes an external sidecar subtitle beside a removed video inside an active library", async () => {
		const client = db.client();
		const mediaDir = join(workDir, "library");
		await mkdir(mediaDir);
		const mediaPath = join(mediaDir, "gone.mkv");
		const sidecarPath = join(mediaDir, "gone.en.srt");
		await writeFile(sidecarPath, "1\n00:00:01,000 --> 00:00:02,000\nHi\n");
		const removedId = await insertMovieMediaFile(client, mediaPath, "movie-sidecar");
		const libraryId = await libraryIdOf(client, removedId);
		await client.insert(schema.libraryPaths).values({ libraryId, stableKey: "sidecar-test-root", path: mediaDir });
		await client
			.insert(schema.subtitles)
			.values({ id: "sub-sidecar", mediaFileId: removedId, language: "en", format: "srt", type: "external", filePath: sidecarPath });

		await createCleaner(() => Promise.resolve()).cleanup(libraryId, [mediaPath]);

		expect(await Bun.file(sidecarPath).exists()).toBeFalse();
	});

	test("never deletes subtitle files stored outside the subtitles root", async () => {
		const client = db.client();
		const removedId = await insertMovieMediaFile(client, "/media/gone.mkv", "movie-gone");
		const libraryId = await libraryIdOf(client, removedId);
		const outsideFile = join(outsideDir, "outside.vtt");
		await writeFile(outsideFile, "WEBVTT\n");
		await client
			.insert(schema.subtitles)
			.values({ mediaFileId: removedId, language: "en", format: "vtt", type: "external", filePath: outsideFile });

		await createCleaner(() => Promise.resolve()).cleanup(libraryId, ["/media/gone.mkv"]);

		expect(await Bun.file(outsideFile).exists()).toBeTrue();
	});

	test("removes the media record when a subtitle file is already gone", async () => {
		const client = db.client();
		const removedId = await insertMovieMediaFile(client, "/media/gone.mkv", "movie-gone");
		const libraryId = await libraryIdOf(client, removedId);
		await client.insert(schema.subtitles).values({
			id: "sub-already-gone",
			mediaFileId: removedId,
			language: "en",
			format: "vtt",
			type: "external",
			filePath: join(subtitlesRoot, "already-gone.vtt"),
		});

		await createCleaner(() => Promise.resolve()).cleanup(libraryId, ["/media/gone.mkv"]);

		expect(await remainingMediaIds(client, libraryId)).toEqual([]);
	});
});

describe("StaleArtifactCleaner failed removals", () => {
	test("keeps the media record when a subtitle file cannot be removed and retries it on the next scan", async () => {
		const client = db.client();
		const removedId = await insertMovieMediaFile(client, "/media/gone.mkv", "movie-gone");
		const libraryId = await libraryIdOf(client, removedId);
		// A directory where the subtitle file belongs: the unlink refuses, like a permission failure would.
		const blockedPath = join(subtitlesRoot, "blocked.vtt");
		await mkdir(blockedPath);
		await client
			.insert(schema.subtitles)
			.values({ id: "sub-blocked", mediaFileId: removedId, language: "en", format: "vtt", type: "external", filePath: blockedPath });
		const emitted: Array<{ libraryId: string; mediaFileId: string }> = [];
		const cleaner = createCleaner((input) => {
			emitted.push({ libraryId: input.libraryId, mediaFileId: input.mediaFileId });

			return Promise.resolve();
		});

		await cleaner.cleanup(libraryId, ["/media/gone.mkv"]);

		expect(await remainingMediaIds(client, libraryId)).toEqual([removedId]);
		expect(emitted).toEqual([]);

		await removeTree(blockedPath);
		await writeFile(blockedPath, "WEBVTT\n");
		await cleaner.cleanup(libraryId, ["/media/gone.mkv"]);

		expect(await remainingMediaIds(client, libraryId)).toEqual([]);
		expect(await Bun.file(blockedPath).exists()).toBeFalse();
		expect(emitted).toEqual([{ libraryId, mediaFileId: removedId }]);
	});

	test("keeps the media record when an extracted VTT rendition cannot be removed and retries it on the next scan", async () => {
		const client = db.client();
		const removedId = await insertMovieMediaFile(client, "/media/gone.mkv", "movie-gone");
		const libraryId = await libraryIdOf(client, removedId);
		// A directory where the path-keyed VTT rendition belongs: its unlink refuses, like a permission failure would.
		const blockedPath = subtitleVttPathFor("global", "/media/gone.mkv", "sub-vtt-blocked", subtitlesRoot);
		await createDirectory(dirname(blockedPath));
		await mkdir(blockedPath);
		await client.insert(schema.subtitles).values({
			id: "sub-vtt-blocked",
			mediaFileId: removedId,
			language: "en",
			format: "vtt",
			type: "embedded",
			streamIndex: 1,
		});
		const emitted: Array<{ libraryId: string; mediaFileId: string }> = [];
		const cleaner = createCleaner((input) => {
			emitted.push({ libraryId: input.libraryId, mediaFileId: input.mediaFileId });

			return Promise.resolve();
		});

		await cleaner.cleanup(libraryId, ["/media/gone.mkv"]);

		expect(await remainingMediaIds(client, libraryId)).toEqual([removedId]);
		expect(emitted).toEqual([]);

		await removeTree(blockedPath);
		await writeFile(blockedPath, "WEBVTT\n");
		await cleaner.cleanup(libraryId, ["/media/gone.mkv"]);

		expect(await remainingMediaIds(client, libraryId)).toEqual([]);
		expect(await Bun.file(blockedPath).exists()).toBeFalse();
		expect(emitted).toEqual([{ libraryId, mediaFileId: removedId }]);
	});

	test("removes the clean media records while another removal fails", async () => {
		const client = db.client();
		const blockedId = await insertMovieMediaFile(client, "/media/blocked.mkv", "movie-blocked");
		const cleanId = await insertMovieMediaFile(client, "/media/clean.mkv", "movie-clean");
		const libraryId = await libraryIdOf(client, blockedId);
		const blockedPath = join(subtitlesRoot, "blocked.vtt");
		const cleanPath = join(subtitlesRoot, "clean.vtt");
		await mkdir(blockedPath);
		await writeFile(cleanPath, "WEBVTT\n");
		await client.insert(schema.subtitles).values([
			{ id: "sub-blocked", mediaFileId: blockedId, language: "en", format: "vtt", type: "external", filePath: blockedPath },
			{ id: "sub-clean", mediaFileId: cleanId, language: "en", format: "vtt", type: "external", filePath: cleanPath },
		]);
		const emitted: Array<{ libraryId: string; mediaFileId: string }> = [];

		await createCleaner((input) => {
			emitted.push({ libraryId: input.libraryId, mediaFileId: input.mediaFileId });

			return Promise.resolve();
		}).cleanup(libraryId, ["/media/blocked.mkv", "/media/clean.mkv"]);

		expect(await remainingMediaIds(client, libraryId)).toEqual([blockedId]);
		expect(await Bun.file(cleanPath).exists()).toBeFalse();
		expect(emitted).toEqual([{ libraryId, mediaFileId: cleanId }]);
	});
});

describe("StaleArtifactCleaner unavailable events", () => {
	test("emits media.file.unavailable for every removed media file and no others", async () => {
		const client = db.client();
		const firstId = await insertMovieMediaFile(client, "/media/gone.mkv", "movie-gone");
		const secondId = await insertMovieMediaFile(client, "/media/gone-too.mkv", "movie-gone-too");
		await insertMovieMediaFile(client, "/media/kept.mkv", "movie-kept");
		const libraryId = await libraryIdOf(client, firstId);
		const emitted: Array<{ libraryId: string; mediaFileId: string }> = [];

		await createCleaner((input) => {
			emitted.push({ libraryId: input.libraryId, mediaFileId: input.mediaFileId });

			return Promise.resolve();
		}).cleanup(libraryId, ["/media/gone.mkv", "/media/gone-too.mkv"]);

		expect(emitted).toHaveLength(2);
		expect(emitted).toContainEqual({ libraryId, mediaFileId: firstId });
		expect(emitted).toContainEqual({ libraryId, mediaFileId: secondId });
	});

	test("emits unavailable events concurrently up to the I/O budget", async () => {
		const client = db.client();
		// Six removals against a budget of three: an unbounded fan-out would peak at six, a sequential one at one.
		const removedPaths = Array.from({ length: 6 }, (_, index) => `/media/gone-${index + 1}.mkv`);
		let libraryId = "";
		for (const [index, path] of removedPaths.entries()) {
			libraryId = await libraryIdOf(client, await insertMovieMediaFile(client, path, `movie-gone-${index + 1}`));
		}
		let inFlight = 0;
		let maxInFlight = 0;

		await createCleaner(async () => {
			inFlight++;
			maxInFlight = Math.max(maxInFlight, inFlight);
			await Bun.sleep(10);
			inFlight--;
		}, 3).cleanup(libraryId, removedPaths);

		expect(maxInFlight).toBe(3);
	});

	test("emits no unavailable events and still removes the rows and subtitle files when no plugin subscribes", async () => {
		const client = db.client();
		const firstId = await insertMovieMediaFile(client, "/media/gone.mkv", "movie-gone");
		await insertMovieMediaFile(client, "/media/gone-too.mkv", "movie-gone-too");
		const keptId = await insertMovieMediaFile(client, "/media/kept.mkv", "movie-kept");
		const libraryId = await libraryIdOf(client, firstId);
		const subtitleFile = join(subtitlesRoot, "gone.vtt");
		await writeFile(subtitleFile, "WEBVTT\n");
		await client.insert(schema.subtitles).values({
			id: "sub-gone",
			mediaFileId: firstId,
			language: "en",
			format: "vtt",
			type: "external",
			filePath: subtitleFile,
		});
		const emitted: Array<{ libraryId: string; mediaFileId: string }> = [];

		await createCleaner(
			(input) => {
				emitted.push({ libraryId: input.libraryId, mediaFileId: input.mediaFileId });

				return Promise.resolve();
			},
			DEFAULT_IO_CONCURRENCY,
			() => false,
		).cleanup(libraryId, ["/media/gone.mkv", "/media/gone-too.mkv"]);

		expect(emitted).toEqual([]);
		expect(await remainingMediaIds(client, libraryId)).toEqual([keptId]);
		expect(await Bun.file(subtitleFile).exists()).toBeFalse();
	});
});
