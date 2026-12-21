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

describe("playback view service", () => {
	test("returns the saved episode position in the playback view progress contract", async () => {
		const { episodeId } = await insertSeriesEpisode(db.client(), null);
		const mediaFile = (await selectMediaFiles(db.client())).find((row) => row.episodeId === episodeId);
		if (!mediaFile) throw new Error("Expected the seeded episode's media file");
		await updateMediaFileDuration(db.client(), mediaFile.id, 1200);
		await insertPlaybackProgress(db.client(), {
			profileId: "profile-1",
			mediaFileId: mediaFile.id,
			position: 600,
			duration: 1200,
			completed: false,
			audioStreamIndex: null,
			subtitleId: null,
			dismissedAt: null,
		});

		const view = await getApi16PlaybackView(mediaFile.id, "profile-1", undefined, new Set(["progress"]));

		expect(view.progress).toMatchObject({ mediaFileId: mediaFile.id, position: 600 });
	});

	test("marks a saved position in the end credits as completed so playback starts at zero", async () => {
		const { episodeId } = await insertSeriesEpisode(db.client(), null);
		const mediaFile = (await selectMediaFiles(db.client())).find((row) => row.episodeId === episodeId);
		if (!mediaFile) throw new Error("Expected the seeded episode's media file");
		await updateMediaFileDuration(db.client(), mediaFile.id, 1200);
		await insertPlaybackProgress(db.client(), {
			profileId: "profile-1",
			mediaFileId: mediaFile.id,
			position: 1080,
			duration: 1200,
			completed: false,
			audioStreamIndex: null,
			subtitleId: null,
			dismissedAt: null,
		});

		const view = await getApi16PlaybackView(mediaFile.id, "profile-1", undefined, new Set(["progress"]));

		expect(view.progress).toMatchObject({ mediaFileId: mediaFile.id, completed: true });
	});

	test("attaches playback actions without dropping the file and progress fields", async () => {
		const { episodeId } = await insertSeriesEpisode(db.client(), null);
		const mediaFile = (await selectMediaFiles(db.client())).find((row) => row.episodeId === episodeId);
		if (!mediaFile) throw new Error("Expected the seeded episode's media file");
		await updateMediaFileDuration(db.client(), mediaFile.id, 1200);
		await insertPlaybackProgress(db.client(), {
			profileId: "profile-1",
			mediaFileId: mediaFile.id,
			position: 600,
			duration: 1200,
			completed: false,
			audioStreamIndex: null,
			subtitleId: null,
			dismissedAt: null,
		});
		const context = toResourceActionContext(
			{ role: "user" },
			{ id: "profile-1" },
			{ trickplay: false, downloads: true, cast: false, discovery: false },
		);

		const view = await getApi16PlaybackView(mediaFile.id, "profile-1", context, new Set(["progress", "actions"]));

		expect(view.actions).toEqual({
			play: { allowed: true },
			download: { allowed: true },
			edit: { allowed: false, code: "permission.denied" },
			delete: { allowed: false, code: "permission.denied" },
			refresh: { allowed: false, code: "permission.denied" },
			identify: { allowed: false, code: "permission.denied" },
			manage: { allowed: false, code: "permission.denied" },
		});
		expect(view.mediaFile.id).toBe(mediaFile.id);
		expect(view.progress).toMatchObject({ mediaFileId: mediaFile.id, position: 600 });
	});

	test("labels the next episode with its display metadata in the playback view", async () => {
		const { episodeId, seasonId } = await insertSeriesEpisode(db.client(), null);
		const firstFile = (await selectMediaFiles(db.client())).find((row) => row.episodeId === episodeId);
		if (!firstFile) throw new Error("Expected the seeded episode's media file");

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
		const { episodeId } = await insertSeriesEpisode(db.client(), null);
		const mediaFile = (await selectMediaFiles(db.client())).find((row) => row.episodeId === episodeId);
		if (!mediaFile) throw new Error("Expected the seeded episode's media file");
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
		await mediaChaptersRepository.replaceChaptersForMediaFile(mediaFileId, [
			{ title: "Second", startSeconds: 600, endSeconds: 1200, index: 1 },
			{ title: "First", startSeconds: 0, endSeconds: 600, index: 0 },
		]);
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
		const { episodeId } = await insertSeriesEpisode(db.client(), null);
		const firstFile = (await selectMediaFiles(db.client())).find((row) => row.episodeId === episodeId);
		if (!firstFile) throw new Error("Expected the seeded episode's media file");
		await updateMediaFileDuration(db.client(), firstFile.id, 1200);

		const [secondFile] = await insertMediaFiles(db.client(), {
			libraryId: firstFile.libraryId,
			metadataId: firstFile.metadataId,
			episodeId,
			filePath: "/tv/show/s01e01-alt.mkv",
			fileName: "s01e01-alt.mkv",
			duration: 1200,
		});
		if (!secondFile) throw new Error("Expected the inserted media file");
		await insertPlaybackProgress(db.client(), {
			profileId: "profile-1",
			mediaFileId: secondFile.id,
			position: 600,
			duration: 1200,
			completed: false,
			audioStreamIndex: null,
			subtitleId: null,
			dismissedAt: null,
		});

		const view = await getApi16PlaybackView(firstFile.id, "profile-1", undefined, new Set(["progress"]));

		expect(view.progress).toMatchObject({ mediaFileId: secondFile.id, position: 600 });
	});

	test("starts from zero when the saved progress belongs to a version with a different duration", async () => {
		const { episodeId } = await insertSeriesEpisode(db.client(), null);
		const firstFile = (await selectMediaFiles(db.client())).find((row) => row.episodeId === episodeId);
		if (!firstFile) throw new Error("Expected the seeded episode's media file");
		await updateMediaFileDuration(db.client(), firstFile.id, 1200);

		const [secondFile] = await insertMediaFiles(db.client(), {
			libraryId: firstFile.libraryId,
			metadataId: firstFile.metadataId,
			episodeId,
			filePath: "/tv/show/s01e01-long.mkv",
			fileName: "s01e01-long.mkv",
			duration: 1800,
		});
		if (!secondFile) throw new Error("Expected the inserted media file");
		await insertPlaybackProgress(db.client(), {
			profileId: "profile-1",
			mediaFileId: secondFile.id,
			position: 600,
			duration: 1800,
			completed: false,
			audioStreamIndex: null,
			subtitleId: null,
			dismissedAt: null,
		});

		const view = await getApi16PlaybackView(firstFile.id, "profile-1", undefined, new Set(["progress"]));

		expect(view.progress).toBeNull();
	});
});

describe("playback view service: latest compatible progress", () => {
	test("prefers the latest compatible episode progress across versions", async () => {
		const { episodeId } = await insertSeriesEpisode(db.client(), null);
		const firstFile = (await selectMediaFiles(db.client())).find((row) => row.episodeId === episodeId);
		if (!firstFile) throw new Error("Expected the seeded episode's media file");
		await updateMediaFileDuration(db.client(), firstFile.id, 1200);

		const [secondFile] = await insertMediaFiles(db.client(), {
			libraryId: firstFile.libraryId,
			metadataId: firstFile.metadataId,
			episodeId,
			filePath: "/tv/show/s01e01-alt.mkv",
			fileName: "s01e01-alt.mkv",
			duration: 1200,
		});
		if (!secondFile) throw new Error("Expected the inserted media file");

		await insertPlaybackProgress(db.client(), {
			profileId: "profile-1",
			mediaFileId: firstFile.id,
			position: 100,
			duration: 1200,
			completed: false,
			audioStreamIndex: null,
			subtitleId: null,
			dismissedAt: null,
			updatedAt: new Date("2026-01-01T00:00:00Z"),
		});
		await insertPlaybackProgress(db.client(), {
			profileId: "profile-1",
			mediaFileId: secondFile.id,
			position: 900,
			duration: 1200,
			completed: false,
			audioStreamIndex: null,
			subtitleId: null,
			dismissedAt: null,
			updatedAt: new Date("2026-01-02T00:00:00Z"),
		});

		const view = await getApi16PlaybackView(firstFile.id, "profile-1", undefined, new Set(["progress"]));

		expect(view.progress).toMatchObject({ mediaFileId: secondFile.id, position: 900 });
	});

	test("falls back to the opened file when the latest progress belongs to a version with a different duration", async () => {
		const { episodeId } = await insertSeriesEpisode(db.client(), null);
		const firstFile = (await selectMediaFiles(db.client())).find((row) => row.episodeId === episodeId);
		if (!firstFile) throw new Error("Expected the seeded episode's media file");
		await updateMediaFileDuration(db.client(), firstFile.id, 1200);

		const [secondFile] = await insertMediaFiles(db.client(), {
			libraryId: firstFile.libraryId,
			metadataId: firstFile.metadataId,
			episodeId,
			filePath: "/tv/show/s01e01-long.mkv",
			fileName: "s01e01-long.mkv",
			duration: 1800,
		});
		if (!secondFile) throw new Error("Expected the inserted media file");

		await insertPlaybackProgress(db.client(), {
			profileId: "profile-1",
			mediaFileId: firstFile.id,
			position: 100,
			duration: 1200,
			completed: false,
			audioStreamIndex: null,
			subtitleId: null,
			dismissedAt: null,
			updatedAt: new Date("2026-01-01T00:00:00Z"),
		});
		await insertPlaybackProgress(db.client(), {
			profileId: "profile-1",
			mediaFileId: secondFile.id,
			position: 600,
			duration: 1800,
			completed: false,
			audioStreamIndex: null,
			subtitleId: null,
			dismissedAt: null,
			updatedAt: new Date("2026-01-02T00:00:00Z"),
		});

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
