import { beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { clearCountCache } from "@/integrations/drizzle-orm/query/table-access/row-count.cache";
import { metadataRepository } from "@/repositories/catalog/metadata/metadata.repository";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import type { MediaFileVideoStreamWrite } from "../media-files.utils";
import { mediaRepository } from "./media-files.repository";

const db = useTestDatabase();

beforeEach(() => {
	// Counts are cached per table + filter signature and the suite shares one process.
	clearCountCache();
});

/** Distinct, increasing timestamps so insertion order never matches the default sort. */
function at(minutes: number): Date {
	return new Date(Date.UTC(2024, 0, 1, 0, minutes));
}

/** Two movies (`movie-1`, `movie-2`) and one episode (`episode-1`), all in `lib-1`. */
async function seedTargets(): Promise<void> {
	const client = db.client();
	await client.insert(schema.libraries).values({ id: "lib-1", name: "Library", type: "movies" });
	await client.insert(schema.metadata).values([
		{ id: "meta-movie-1", stableKey: "movie-1", title: "Heat", type: "movie", releaseDate: "1995-12-15" },
		{ id: "meta-movie-2", stableKey: "movie-2", title: "Ronin", type: "movie", releaseDate: "1998-09-24" },
		{ id: "meta-show", stableKey: "show", title: "Show", type: "tv_show", releaseDate: "2000-01-01" },
	]);
	await client.insert(schema.movies).values([
		{ id: "movie-1", stableKey: "movie-1", metadataId: "meta-movie-1" },
		{ id: "movie-2", stableKey: "movie-2", metadataId: "meta-movie-2" },
	]);
	await client.insert(schema.seasons).values({ id: "season-1", stableKey: "show-s1", metadataId: "meta-show", seasonNumber: 1 });
	await client.insert(schema.episodes).values({ id: "episode-1", stableKey: "show-s1e1", seasonId: "season-1", episodeNumber: 1 });
}

async function insertMovieFile(id: string, movieId: "movie-1" | "movie-2", isDefault = false): Promise<void> {
	await db
		.client()
		.insert(schema.mediaFiles)
		.values({
			id,
			libraryId: "lib-1",
			metadataId: movieId === "movie-1" ? "meta-movie-1" : "meta-movie-2",
			movieId,
			fileName: `${id}.mkv`,
			filePath: `/media/${id}.mkv`,
			size: 1_000,
			duration: 3_600,
			isDefault,
		});
}

async function insertEpisodeFile(id: string, isDefault = false): Promise<void> {
	await db
		.client()
		.insert(schema.mediaFiles)
		.values({
			id,
			libraryId: "lib-1",
			metadataId: "meta-show",
			episodeId: "episode-1",
			fileName: `${id}.mkv`,
			filePath: `/tv/${id}.mkv`,
			size: 1_000,
			duration: 1_500,
			isDefault,
		});
}

async function defaultFlags(): Promise<Record<string, boolean>> {
	const rows = await db.client().select({ id: schema.mediaFiles.id, isDefault: schema.mediaFiles.isDefault }).from(schema.mediaFiles);

	return Object.fromEntries(rows.map((row) => [row.id, row.isDefault]));
}

function storedRuntime(metadataId: string): number | null {
	const row = db.sqlite().query("SELECT runtime_seconds AS value FROM metadata WHERE id = ?").get(metadataId) as
		| { value: number | null }
		| undefined;

	return row?.value ?? null;
}

function storedDefaultVideoHeight(fileId: string): number | null {
	const row = db.sqlite().query("SELECT default_video_height AS value FROM media_files WHERE id = ?").get(fileId) as
		| { value: number }
		| undefined;

	return row?.value ?? null;
}

/** Ingests a movie file through the real writer so the maintained summaries run. */
async function createMovieFile(filePath: string, duration: number | null): Promise<string> {
	return await createFileWithStreams(filePath, [], duration);
}

describe("mediaRepository.setDefault", () => {
	test("moves the default flag to another file of the same movie", async () => {
		await seedTargets();
		await insertMovieFile("mf-a", "movie-1", true);
		await insertMovieFile("mf-b", "movie-1");

		await mediaRepository.setDefault("mf-b", true, db.client());

		expect(await defaultFlags()).toEqual({ "mf-a": false, "mf-b": true });
	});

	test("moves the default flag between files of the same episode", async () => {
		await seedTargets();
		await insertEpisodeFile("ep-a", true);
		await insertEpisodeFile("ep-b");

		await mediaRepository.setDefault("ep-b", true, db.client());

		expect(await defaultFlags()).toEqual({ "ep-a": false, "ep-b": true });
	});

	test("leaves the default file of another movie untouched", async () => {
		await seedTargets();
		await insertMovieFile("mf-a", "movie-1", true);
		await insertMovieFile("mf-b", "movie-1");
		await insertMovieFile("mf-c", "movie-2", true);

		await mediaRepository.setDefault("mf-b", true, db.client());

		expect(await defaultFlags()).toEqual({ "mf-a": false, "mf-b": true, "mf-c": true });
	});

	test("unsetting a non-default file leaves the current default in place", async () => {
		await seedTargets();
		await insertMovieFile("mf-a", "movie-1", true);
		await insertMovieFile("mf-b", "movie-1");

		await mediaRepository.setDefault("mf-b", false, db.client());

		expect(await defaultFlags()).toEqual({ "mf-a": true, "mf-b": false });
	});

	test("changes nothing when the media file does not exist", async () => {
		await seedTargets();
		await insertMovieFile("mf-a", "movie-1", true);

		await mediaRepository.setDefault("mf-missing", true, db.client());

		expect(await defaultFlags()).toEqual({ "mf-a": true });
	});
});

describe("media file boolean-filter pages", () => {
	test("isDefault true returns only default files in newest-first page order", async () => {
		await seedTargets();
		await db
			.client()
			.insert(schema.mediaFiles)
			.values([
				{
					id: "mf-default-early",
					libraryId: "lib-1",
					metadataId: "meta-movie-1",
					movieId: "movie-1",
					fileName: "mf-default-early.mkv",
					filePath: "/media/mf-default-early.mkv",
					isDefault: true,
					createdAt: at(1),
				},
				{
					id: "mf-default-late",
					libraryId: "lib-1",
					metadataId: "meta-movie-2",
					movieId: "movie-2",
					fileName: "mf-default-late.mkv",
					filePath: "/media/mf-default-late.mkv",
					isDefault: true,
					createdAt: at(2),
				},
				{
					id: "mf-not-default",
					libraryId: "lib-1",
					metadataId: "meta-movie-1",
					movieId: "movie-1",
					fileName: "mf-not-default.mkv",
					filePath: "/media/mf-not-default.mkv",
					isDefault: false,
					createdAt: at(3),
				},
			]);

		const page = await mediaRepository.findPage({ isDefault: true, limit: 10, fields: "id" });

		expect(page.data.map((row) => row.id)).toEqual(["mf-default-late", "mf-default-early"]);
		expect(page.total).toBe(2);
	});

	test("isEnabled false returns only disabled files in newest-first page order", async () => {
		await seedTargets();
		await db
			.client()
			.insert(schema.mediaFiles)
			.values([
				{
					id: "mf-disabled-early",
					libraryId: "lib-1",
					metadataId: "meta-movie-1",
					movieId: "movie-1",
					fileName: "mf-disabled-early.mkv",
					filePath: "/media/mf-disabled-early.mkv",
					isEnabled: false,
					createdAt: at(1),
				},
				{
					id: "mf-disabled-late",
					libraryId: "lib-1",
					metadataId: "meta-movie-2",
					movieId: "movie-2",
					fileName: "mf-disabled-late.mkv",
					filePath: "/media/mf-disabled-late.mkv",
					isEnabled: false,
					createdAt: at(2),
				},
				{
					id: "mf-enabled",
					libraryId: "lib-1",
					metadataId: "meta-movie-1",
					movieId: "movie-1",
					fileName: "mf-enabled.mkv",
					filePath: "/media/mf-enabled.mkv",
					isEnabled: true,
					createdAt: at(3),
				},
			]);

		const page = await mediaRepository.findPage({ isEnabled: false, limit: 10, fields: "id" });

		expect(page.data.map((row) => row.id)).toEqual(["mf-disabled-late", "mf-disabled-early"]);
		expect(page.total).toBe(2);
	});
});

describe("media file runtime summary", () => {
	test("a second longer file raises the stored runtime and deleting the longest falls back", async () => {
		await seedTargets();
		const shortId = await createMovieFile("/media/short.mkv", 3_600);
		const longId = await createMovieFile("/media/long.mkv", 7_200);

		expect(storedRuntime("meta-movie-1")).toBe(7_200);

		await mediaRepository.deleteByIds([longId]);
		expect(storedRuntime("meta-movie-1")).toBe(3_600);

		await mediaRepository.deleteByIds([shortId]);
		expect(storedRuntime("meta-movie-1")).toBeNull();
	});

	test("deleting files by library path clears the runtime they held", async () => {
		await seedTargets();
		await createMovieFile("/media/only.mkv", 3_600);

		await mediaRepository.deleteByLibraryAndPaths({ libraryId: "lib-1", filePaths: ["/media/only.mkv"] });

		expect(storedRuntime("meta-movie-1")).toBeNull();
	});

	test("re-pointing a file moves the runtime to the new title", async () => {
		await seedTargets();
		const fileId = await createMovieFile("/media/moved.mkv", 4_200);

		await mediaRepository.reassign({
			mediaFileId: fileId,
			metadataId: "meta-movie-2",
			movieId: "movie-2",
			episodeId: null,
		});

		expect(storedRuntime("meta-movie-1")).toBeNull();
		expect(storedRuntime("meta-movie-2")).toBe(4_200);
	});

	test("a technical refresh stores the newly probed duration", async () => {
		await seedTargets();
		await insertMovieFile("file-1", "movie-1");

		await replaceFileStreams("file-1", [], 5_400);

		expect(storedRuntime("meta-movie-1")).toBe(5_400);
	});
});

describe("media file folder summary", () => {
	async function seedFolderPaths(paths: string[]): Promise<void> {
		await db
			.client()
			.insert(schema.libraryPaths)
			.values(paths.map((path, index) => ({ id: `lp-${index}`, libraryId: "lib-1", stableKey: `lib-1:${path}`, path })));
	}

	function storedFolder(metadataId: string): string | null {
		const row = db.sqlite().query("SELECT folder_path AS value FROM metadata WHERE id = ?").get(metadataId) as
			| { value: string | null }
			| undefined;

		return row?.value ?? null;
	}

	test("linking a file stores its library folder", async () => {
		await seedTargets();
		await seedFolderPaths(["/media"]);

		await createMovieFile("/media/heat.mkv", 3_600);

		expect(storedFolder("meta-movie-1")).toBe("/media");
	});

	test("deleting the last file clears the stored folder", async () => {
		await seedTargets();
		await seedFolderPaths(["/media"]);
		const fileId = await createMovieFile("/media/heat.mkv", 3_600);

		await mediaRepository.deleteByIds([fileId]);

		expect(storedFolder("meta-movie-1")).toBeNull();
	});

	test("re-pointing a file moves the folder to the new title", async () => {
		await seedTargets();
		await seedFolderPaths(["/media"]);
		const fileId = await createMovieFile("/media/moved.mkv", 3_600);

		await mediaRepository.reassign({ mediaFileId: fileId, metadataId: "meta-movie-2", movieId: "movie-2", episodeId: null });

		expect(storedFolder("meta-movie-1")).toBeNull();
		expect(storedFolder("meta-movie-2")).toBe("/media");
	});
});

describe("media file presence stamp", () => {
	test("adds and removes the title from the recently-added list as its only file appears and disappears", async () => {
		await seedTargets();

		const createdId = await createFileWithStreams("/media/heat.mkv", []);

		const afterCreate = await metadataRepository.findRecentlyAddedByTypes(["movie"], 10);
		expect(afterCreate.get("movie")?.map((row) => row.id)).toEqual(["meta-movie-1"]);

		await mediaRepository.deleteByIds([createdId]);

		const afterDelete = await metadataRepository.findRecentlyAddedByTypes(["movie"], 10);
		expect(afterDelete.get("movie")?.map((row) => row.id)).toEqual([]);
	});
});

/** Every column of a probed stream; the test sets only the fields it is about. */
const VIDEO_STREAM = {
	codecLongName: null,
	profile: null,
	pixelFormat: null,
	colorRange: null,
	colorTransfer: null,
	colorPrimaries: null,
	colorSpace: null,
	doviProfile: null,
	frameRate: null,
	bitRate: null,
	language: null,
	title: null,
	isDefault: false,
	isForced: false,
};

const AUDIO_STREAM = {
	codecLongName: null,
	channelLayout: null,
	sampleRate: null,
	bitRate: null,
	language: null,
	title: null,
	isDefault: false,
	isForced: false,
	isCommentary: false,
	isVisualImpaired: false,
};

/** Ingests one movie file with the given probed video streams through the real writer. */
async function createFileWithStreams(
	filePath: string,
	videoStreams: MediaFileVideoStreamWrite[],
	duration: number | null = 3_600,
): Promise<string> {
	const created = await mediaRepository.createWithStreams({
		libraryId: "lib-1",
		metadataId: "meta-movie-1",
		movieId: "movie-1",
		episodeId: null,
		filePath,
		fileName: filePath.slice(filePath.lastIndexOf("/") + 1),
		formatName: "matroska",
		duration,
		size: 1_000,
		bitRate: null,
		source: null,
		edition: null,
		qualityTag: null,
		sourceMtimeMs: null,
		isEnabled: true,
		videoStreams,
		audioStreams: [],
	});

	return created.mediaFile.id;
}

/** Replaces the probed technical data of one file through the real writer. */
async function replaceFileStreams(fileId: string, videoStreams: MediaFileVideoStreamWrite[], duration = 3_600): Promise<void> {
	await mediaRepository.replaceTechnicalData({
		mediaFileId: fileId,
		size: 1_000,
		sourceMtimeMs: 1,
		data: {
			formatName: "matroska",
			duration,
			bitRate: null,
			source: null,
			edition: null,
			qualityTag: null,
			videoStreams,
			audioStreams: [],
			subtitles: [],
		},
	});
}

describe("media file video color range", () => {
	test("stored a probed full range on the ingested stream row", async () => {
		await seedTargets();

		const fileId = await createFileWithStreams("/media/full-range.mkv", [
			{ ...VIDEO_STREAM, index: 0, codecName: "h264", width: 1920, height: 1080, colorRange: "pc" },
		]);

		const [row] = await db
			.client()
			.select({ colorRange: schema.mediaFileVideoStreams.colorRange })
			.from(schema.mediaFileVideoStreams)
			.where(eq(schema.mediaFileVideoStreams.mediaFileId, fileId));
		expect(row?.colorRange).toBe("pc");
	});

	test("a refresh replaces the stored color range with the new probe value", async () => {
		await seedTargets();
		await insertMovieFile("file-1", "movie-1");
		await db.client().insert(schema.mediaFileVideoStreams).values({
			mediaFileId: "file-1",
			index: 0,
			codecName: "h264",
			width: 1920,
			height: 1080,
			colorRange: "tv",
		});

		await replaceFileStreams("file-1", [{ ...VIDEO_STREAM, index: 0, codecName: "hevc", width: 3840, height: 2160, colorRange: "pc" }]);

		const [row] = await db
			.client()
			.select({ colorRange: schema.mediaFileVideoStreams.colorRange })
			.from(schema.mediaFileVideoStreams)
			.where(eq(schema.mediaFileVideoStreams.mediaFileId, "file-1"));
		expect(row?.colorRange).toBe("pc");
	});
});

describe("stored default video height", () => {
	test("ingest stores the default stream height of the new file", async () => {
		await seedTargets();

		const fileId = await createFileWithStreams("/media/heat.mkv", [
			{ ...VIDEO_STREAM, index: 0, codecName: "h264", width: 1280, height: 720 },
			{ ...VIDEO_STREAM, index: 1, codecName: "h264", width: 1920, height: 1080, isDefault: true },
		]);

		expect(storedDefaultVideoHeight(fileId)).toBe(1080);
	});

	test("a technical refresh stores the replacement streams' default height", async () => {
		await seedTargets();
		await insertMovieFile("file-1", "movie-1");

		await replaceFileStreams("file-1", [
			{ ...VIDEO_STREAM, index: 0, codecName: "h264", width: 1280, height: 720 },
			{ ...VIDEO_STREAM, index: 1, codecName: "hevc", width: 3840, height: 2160, isDefault: true },
		]);

		expect(storedDefaultVideoHeight("file-1")).toBe(2160);
	});

	test("a technical refresh without video streams stores zero", async () => {
		await seedTargets();
		await insertMovieFile("file-1", "movie-1");
		await replaceFileStreams("file-1", [{ ...VIDEO_STREAM, index: 0, codecName: "hevc", width: 3840, height: 2160, isDefault: true }]);
		await replaceFileStreams("file-1", []);

		expect(storedDefaultVideoHeight("file-1")).toBe(0);
	});
});

describe("mediaRepository.replaceTechnicalData", () => {
	test("keeps the stored streams when the database rejects a new video stream", async () => {
		await seedTargets();
		await insertMovieFile("file-1", "movie-1");
		await db
			.client()
			.insert(schema.mediaFileVideoStreams)
			.values({ mediaFileId: "file-1", index: 0, codecName: "h264", width: 1920, height: 1080 });
		await db.client().insert(schema.mediaFileAudioStreams).values({ mediaFileId: "file-1", index: 0, codecName: "aac", channels: 2 });

		const replacing = mediaRepository.replaceTechnicalData({
			mediaFileId: "file-1",
			size: 1_000,
			sourceMtimeMs: 1,
			data: {
				formatName: "matroska",
				duration: 3_600,
				bitRate: null,
				source: null,
				edition: null,
				qualityTag: null,
				// A probe that reports a stream with no width: the database check rejects the whole video insert.
				videoStreams: [
					{ ...VIDEO_STREAM, index: 0, codecName: "hevc", width: 3840, height: 2160 },
					{ ...VIDEO_STREAM, index: 1, codecName: "mjpeg", width: 0, height: 0 },
				],
				audioStreams: [{ ...AUDIO_STREAM, index: 1, codecName: "opus", channels: 2 }],
				subtitles: [],
			},
		});

		await expect(replacing).rejects.toMatchObject({ cause: { code: "SQLITE_CONSTRAINT_CHECK" } });

		const videoRows = await db
			.client()
			.select({ index: schema.mediaFileVideoStreams.index, codecName: schema.mediaFileVideoStreams.codecName })
			.from(schema.mediaFileVideoStreams);
		const audioRows = await db
			.client()
			.select({ index: schema.mediaFileAudioStreams.index, codecName: schema.mediaFileAudioStreams.codecName })
			.from(schema.mediaFileAudioStreams);
		expect(videoRows).toEqual([{ index: 0, codecName: "h264" }]);
		expect(audioRows).toEqual([{ index: 0, codecName: "aac" }]);
	});
});

describe("hasMediaFileInDirectory", () => {
	test("matches only paths under the directory, not siblings that share the prefix", async () => {
		await seedTargets();
		const client = db.client();
		const base = { libraryId: "lib-1", metadataId: "meta-movie-1", movieId: "movie-1", size: 1 };
		await client.insert(schema.mediaFiles).values([
			{ ...base, id: "in-dir", fileName: "a.mkv", filePath: "/media/a/a.mkv" },
			{ ...base, id: "nested", fileName: "b.mkv", filePath: "/media/a/sub/b.mkv" },
			{ ...base, id: "sibling", fileName: "c.mkv", filePath: "/media/ab/c.mkv" },
			{ ...base, id: "prefix-char", fileName: "d.mkv", filePath: "/media/a0.mkv" },
		]);

		expect(await mediaRepository.hasMediaFileInDirectory("/media/a")).toBe(true);
		expect(await mediaRepository.hasMediaFileInDirectory("/media/ab")).toBe(true);

		await client.delete(schema.mediaFiles).where(eq(schema.mediaFiles.id, "in-dir"));
		expect(await mediaRepository.hasMediaFileInDirectory("/media/a")).toBe(true);
		await client.delete(schema.mediaFiles).where(eq(schema.mediaFiles.id, "nested"));

		expect(await mediaRepository.hasMediaFileInDirectory("/media/a")).toBe(false);
		expect(await mediaRepository.hasMediaFileInDirectory("/media/a0")).toBe(false);
		expect(await mediaRepository.hasMediaFileInDirectory("/media")).toBe(true);
	});
});
