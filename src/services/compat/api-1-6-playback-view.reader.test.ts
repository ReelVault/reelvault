import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { systemSettingsStore } from "@/config/system-settings.store";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { mediaChaptersRepository } from "@/repositories/media/media-chapters.repository";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { toResourceActionContext } from "@/services/auth/permissions/resource-actions.service";
import { subtitleDelayService } from "@/services/playback/preferences/subtitle-delay.service";

import { insertMovieMediaFile, insertSeriesEpisode } from "../../../tests/helpers/media.fixture";
import { stubMethod } from "../../../tests/helpers/method-stub.helper";
import {
	insertMediaFiles,
	insertMediaMarkers,
	insertPlaybackProgress,
	insertProfiles,
	insertUsers,
	selectMediaFiles,
	updateMediaFileDuration,
} from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { getApi16PlaybackView } from "./api-1-6-playback-view.reader";

const db = useTestDatabase();

beforeEach(async () => {
	await insertUsers(db.client(), { id: "user-1", name: "Ada", email: "ada@example.test", emailVerified: true });
	await insertProfiles(db.client(), { id: "profile-1", userId: "user-1", name: "Main" });
});

afterEach(() => systemSettingsStore.clearRuntimeValues());

type EpisodeFile = Awaited<ReturnType<typeof selectMediaFiles>>[number];

async function seedEpisodeFile(durationSeconds?: number) {
	const seeded = await insertSeriesEpisode(db.client(), null);
	const mediaFile = (await selectMediaFiles(db.client())).find((row) => row.episodeId === seeded.episodeId);
	if (!mediaFile) throw new Error("Expected the seeded episode's media file");
	if (durationSeconds !== undefined) await updateMediaFileDuration(db.client(), mediaFile.id, durationSeconds);

	return { ...seeded, mediaFile };
}

async function appendEpisodeVersion(baseFile: EpisodeFile, episodeId: string, fileName: string, duration: number): Promise<{ id: string }> {
	const [file] = await insertMediaFiles(db.client(), {
		libraryId: baseFile.libraryId,
		metadataId: baseFile.metadataId,
		episodeId,
		filePath: `/tv/show/${fileName}`,
		fileName,
		duration,
	});
	if (!file) throw new Error("Expected the inserted media file");

	return file;
}

async function insertFileProgress(mediaFileId: string, position: number, duration: number, updatedAt?: Date): Promise<void> {
	await insertPlaybackProgress(db.client(), {
		profileId: "profile-1",
		mediaFileId,
		position,
		duration,
		completed: false,
		audioStreamIndex: null,
		subtitleId: null,
		dismissedAt: null,
		...(updatedAt === undefined ? {} : { updatedAt }),
	});
}

const DENIED_ACTIONS = { allowed: false, code: "permission.denied" } as const;
const PLAYABLE_ACTIONS = {
	play: { allowed: true },
	download: { allowed: true },
	edit: DENIED_ACTIONS,
	delete: DENIED_ACTIONS,
	refresh: DENIED_ACTIONS,
	identify: DENIED_ACTIONS,
	manage: DENIED_ACTIONS,
} as const;

describe("playback view service", () => {
	test("returns the saved episode position in the playback view progress contract", async () => {
		const { mediaFile } = await seedEpisodeFile(1200);
		await insertFileProgress(mediaFile.id, 600, 1200);

		const view = await getApi16PlaybackView(mediaFile.id, "profile-1", undefined, new Set(["progress"]));

		expect(view.progress).toMatchObject({ mediaFileId: mediaFile.id, position: 600 });
	});

	test("marks a saved position in the end credits as completed so playback starts at zero", async () => {
		const { mediaFile } = await seedEpisodeFile(1200);
		await insertFileProgress(mediaFile.id, 1080, 1200);

		const view = await getApi16PlaybackView(mediaFile.id, "profile-1", undefined, new Set(["progress"]));

		expect(view.progress).toMatchObject({ mediaFileId: mediaFile.id, completed: true });
	});

	test("attaches playback actions without dropping the file and progress fields", async () => {
		const { mediaFile } = await seedEpisodeFile(1200);
		await insertFileProgress(mediaFile.id, 600, 1200);
		const context = toResourceActionContext(
			{ role: "user" },
			{ id: "profile-1" },
			{ trickplay: false, downloads: true, cast: false, discovery: false },
		);

		const view = await getApi16PlaybackView(mediaFile.id, "profile-1", context, new Set(["progress", "actions"]));

		expect(view.actions).toEqual(PLAYABLE_ACTIONS);
		expect(view.mediaFile.id).toBe(mediaFile.id);
		expect(view.progress).toMatchObject({ mediaFileId: mediaFile.id, position: 600 });
	});

	test("labels the next episode with its display metadata in the playback view", async () => {
		const { seasonId, mediaFile: firstFile } = await seedEpisodeFile();

		const [nextEpisode] = await db
			.client()
			.insert(schema.episodes)
			.values({ stableKey: "show-1-s1e2", seasonId, episodeNumber: 2, title: "The Long Night" })
			.returning({ id: schema.episodes.id });
		if (!nextEpisode) throw new Error("Expected the inserted episode");
		const [nextFile] = await insertMediaFiles(db.client(), {
			libraryId: firstFile.libraryId,
			metadataId: firstFile.metadataId,
			episodeId: nextEpisode.id,
			filePath: "/tv/show/s01e02.mkv",
			fileName: "s01e02.mkv",
		});
		if (!nextFile) throw new Error("Expected the inserted media file");

		const view = await getApi16PlaybackView(firstFile.id, "profile-1", undefined, new Set(["nextEpisode"]));

		expect(view.nextEpisode).toMatchObject({
			type: "next_episode",
			mediaFileId: nextFile.id,
			seasonNumber: 1,
			episodeNumber: 2,
			episodeTitle: "The Long Night",
			seriesTitle: "Show",
			year: 2020,
		});
		expect(view.nextEpisode).not.toHaveProperty("resumePositionSeconds");
	});
});

describe("playback view service: segment decisions", () => {
	test("exposes the resolved segment modes and per-marker decisions", async () => {
		const { mediaFile } = await seedEpisodeFile();
		await insertMediaMarkers(db.client(), {
			id: "marker-intro",
			mediaFileId: mediaFile.id,
			type: "intro",
			startSeconds: 0,
			endSeconds: 30,
			source: "manual",
		});
		systemSettingsStore.setRuntimeValue("markers.segmentMode.intro", "ask");

		const view = await getApi16PlaybackView(mediaFile.id, "profile-1", undefined, new Set(["segments", "segmentModes"]));

		expect(view.segmentModes).toMatchObject({
			intro: "ask",
			credits: "ask",
			recap: "ask",
			preview: "ask",
			chapter: "ask",
			highlight: "ask",
		});
		expect(view.segments).toEqual([{ markerId: "marker-intro", type: "intro", mode: "ask", autoSkip: false, offer: true }]);
	});
});

describe("playback view service: chapters", () => {
	test("includes the selected file's chapters in playback order", async () => {
		const mediaFileId = await insertMovieMediaFile(db.client(), "/media/view-with-chapters.mkv");
		const chapters = [
			{ title: "Second", startSeconds: 600, endSeconds: 1200, index: 1 },
			{ title: "First", startSeconds: 0, endSeconds: 600, index: 0 },
		];
		await mediaChaptersRepository.replaceChaptersForMediaFile(mediaFileId, chapters);
		const stored = await mediaChaptersRepository.findByMediaFileId(mediaFileId);

		const view = await getApi16PlaybackView(mediaFileId, "profile-1", undefined, new Set(["chapters"]));

		expect(view.chapters).toEqual(
			stored.map((row) => ({
				id: row.id,
				title: row.title,
				startSeconds: row.startSeconds,
				endSeconds: row.endSeconds,
				index: row.chapterIndex,
			})),
		);
	});

	test("omits chapters when the file has none", async () => {
		const mediaFileId = await insertMovieMediaFile(db.client(), "/media/view-without-chapters.mkv");

		const view = await getApi16PlaybackView(mediaFileId, "profile-1", undefined, new Set(["chapters"]));

		expect("chapters" in view).toBe(false);
	});
});

describe("playback view service: media-file versions", () => {
	test("resumes an episode from progress saved on another media-file version", async () => {
		const { episodeId, mediaFile: firstFile } = await seedEpisodeFile(1200);

		const secondFile = await appendEpisodeVersion(firstFile, episodeId, "s01e01-alt.mkv", 1200);
		await insertFileProgress(secondFile.id, 600, 1200);

		const view = await getApi16PlaybackView(firstFile.id, "profile-1", undefined, new Set(["progress"]));

		expect(view.progress).toMatchObject({ mediaFileId: secondFile.id, position: 600 });
	});

	test("starts from zero when the saved progress belongs to a version with a different duration", async () => {
		const { episodeId, mediaFile: firstFile } = await seedEpisodeFile(1200);

		const secondFile = await appendEpisodeVersion(firstFile, episodeId, "s01e01-long.mkv", 1800);
		await insertFileProgress(secondFile.id, 600, 1800);

		const view = await getApi16PlaybackView(firstFile.id, "profile-1", undefined, new Set(["progress"]));

		expect(view.progress).toBeNull();
	});
});

describe("playback view service: latest compatible progress", () => {
	test("prefers the latest compatible episode progress across versions", async () => {
		const { episodeId, mediaFile: firstFile } = await seedEpisodeFile(1200);

		const secondFile = await appendEpisodeVersion(firstFile, episodeId, "s01e01-alt.mkv", 1200);

		await insertFileProgress(firstFile.id, 100, 1200, new Date("2026-01-01T00:00:00Z"));
		await insertFileProgress(secondFile.id, 900, 1200, new Date("2026-01-02T00:00:00Z"));

		const view = await getApi16PlaybackView(firstFile.id, "profile-1", undefined, new Set(["progress"]));

		expect(view.progress).toMatchObject({ mediaFileId: secondFile.id, position: 900 });
	});

	test("falls back to the opened file when the latest progress belongs to a version with a different duration", async () => {
		const { episodeId, mediaFile: firstFile } = await seedEpisodeFile(1200);

		const secondFile = await appendEpisodeVersion(firstFile, episodeId, "s01e01-long.mkv", 1800);

		await insertFileProgress(firstFile.id, 100, 1200, new Date("2026-01-01T00:00:00Z"));
		await insertFileProgress(secondFile.id, 600, 1800, new Date("2026-01-02T00:00:00Z"));

		const view = await getApi16PlaybackView(firstFile.id, "profile-1", undefined, new Set(["progress"]));

		expect(view.progress).toMatchObject({ mediaFileId: firstFile.id, position: 100 });
	});
});

describe("playback view stream flags", () => {
	test("exposes audio-description and subtitle flags in the playback view", async () => {
		const mediaFileId = await insertMovieMediaFile(db.client(), "/media/view-flags.mkv", "movie-view-flags");
		await db.client().insert(schema.mediaFileAudioStreams).values({
			mediaFileId,
			index: 0,
			codecName: "aac",
			channels: 2,
			isCommentary: false,
			isVisualImpaired: true,
		});
		await db.client().insert(schema.subtitles).values({
			mediaFileId,
			language: "en",
			format: "subrip",
			type: "embedded",
			streamIndex: 1,
			machineTranslated: true,
			foreignPartsOnly: false,
			fps: 24,
		});

		const view = await getApi16PlaybackView(mediaFileId, "profile-1", undefined, new Set(["subtitles"]));

		expect(view.mediaFile.audioStreams[0]).toMatchObject({ isCommentary: false, isVisualImpaired: true });
		expect(view.subtitles?.[0]).toMatchObject({ machineTranslated: true, foreignPartsOnly: false, fps: 24 });
	});

	test("resolves the subtitle delay from the loaded file row without an identity re-read", async () => {
		const mediaFileId = await insertMovieMediaFile(db.client(), "/movie-delay-loaded.mkv");
		await subtitleDelayService.setSeries("movie-1", -2_500, "profile-1");
		const identityRead = stubMethod(mediaRepository, "findIdentity", () => {
			throw new Error("the loaded title id must be threaded, not re-read");
		});

		try {
			const view = await getApi16PlaybackView(mediaFileId, "profile-1", undefined, new Set(["subtitleDelayMs"]));

			expect(view.subtitleDelayMs).toBe(-2_500);
			expect(identityRead.calls).toHaveLength(0);
		} finally {
			identityRead.restore();
		}
	});
});
