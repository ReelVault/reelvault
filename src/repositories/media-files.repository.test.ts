import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { mediaRepository } from "@/repositories/media-files.repository";
import { metadataRepository } from "@/repositories/metadata.repository";
import { useTestDatabase } from "../../tests/helpers/test-database.helper";

const db = useTestDatabase();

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

describe("media file presence stamp", () => {
	test("adds and removes the title from the recently-added list as its only file appears and disappears", async () => {
		await seedTargets();

		const created = await mediaRepository.createWithStreams({
			libraryId: "lib-1",
			metadataId: "meta-movie-1",
			movieId: "movie-1",
			episodeId: null,
			filePath: "/media/heat.mkv",
			fileName: "heat.mkv",
			formatName: "matroska",
			duration: 3_600,
			size: 1_000,
			bitRate: null,
			source: null,
			edition: null,
			qualityTag: null,
			sourceMtimeMs: null,
			isEnabled: true,
			videoStreams: [],
			audioStreams: [],
		});

		const afterCreate = await metadataRepository.findRecentlyAddedByTypes(["movie"], 10);
		expect(afterCreate.get("movie")?.map((row) => row.id)).toEqual(["meta-movie-1"]);

		await mediaRepository.deleteByIds([created.mediaFile.id]);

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
};

describe("media file video color range", () => {
	test("stored a probed full range on the ingested stream row", async () => {
		await seedTargets();

		const created = await mediaRepository.createWithStreams({
			libraryId: "lib-1",
			metadataId: "meta-movie-1",
			movieId: "movie-1",
			episodeId: null,
			filePath: "/media/full-range.mkv",
			fileName: "full-range.mkv",
			formatName: "matroska",
			duration: 3_600,
			size: 1_000,
			bitRate: null,
			source: null,
			edition: null,
			qualityTag: null,
			sourceMtimeMs: null,
			isEnabled: true,
			videoStreams: [{ ...VIDEO_STREAM, index: 0, codecName: "h264", width: 1920, height: 1080, colorRange: "pc" }],
			audioStreams: [],
		});

		const [row] = await db
			.client()
			.select({ colorRange: schema.mediaFileVideoStreams.colorRange })
			.from(schema.mediaFileVideoStreams)
			.where(eq(schema.mediaFileVideoStreams.mediaFileId, created.mediaFile.id));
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

		await mediaRepository.replaceTechnicalData({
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
				videoStreams: [{ ...VIDEO_STREAM, index: 0, codecName: "hevc", width: 3840, height: 2160, colorRange: "pc" }],
				audioStreams: [],
				subtitles: [],
			},
		});

		const [row] = await db
			.client()
			.select({ colorRange: schema.mediaFileVideoStreams.colorRange })
			.from(schema.mediaFileVideoStreams)
			.where(eq(schema.mediaFileVideoStreams.mediaFileId, "file-1"));
		expect(row?.colorRange).toBe("pc");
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
