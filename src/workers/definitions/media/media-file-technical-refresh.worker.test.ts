import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { systemSettingsStore } from "@/config/system-settings.store";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { FFProbeResult } from "@/integrations/ffprobe/ffprobe.types";
import { videoParser } from "@/modules/scanner/probe/video-parser.service";
import { mediaChaptersRepository } from "@/repositories/media/media-chapters.repository";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { mediaMarkersRepository } from "@/repositories/media/media-markers.repository";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { getFileStats as actualGetFileStats } from "@/utils/filesystem/file.utils";

import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../tests/helpers/module-mock.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { refreshMediaFileTechnicalData } from "./media-file-technical-refresh.worker";

// The paths are fixtures, not real files: ffprobe and file stats leave the process.
const realGetFileStats = actualGetFileStats;
let statsImpl: (path: string) => Promise<unknown> = realGetFileStats;
mockModuleWithRealExports("@/utils/filesystem/file.utils", {
	getFileStats: (path: string) => statsImpl(path),
});

let trickplayEnqueues = 0;
mockModuleWithRealExports("@/workers/definitions/media/trickplay-generate.worker", {
	enqueueTrickplayGenerationForLibrary: () => {
		trickplayEnqueues++;
		return Promise.resolve(undefined);
	},
});

let chapterWrites = 0;

const db = useTestDatabase();
const stubs: MethodStub[] = [];
const realReplaceTechnicalData = mediaRepository.replaceTechnicalData.bind(mediaRepository);
const realReplaceMarkers = mediaMarkersRepository.replaceMarkersForMediaFile.bind(mediaMarkersRepository);
const realReplaceChapters = mediaChaptersRepository.replaceChaptersForMediaFile.bind(mediaChaptersRepository);
let technicalWrites = 0;
let markerWrites = 0;
const published: Array<{ event: string; payload: unknown }> = [];

function probe(chapters?: FFProbeResult["chapters"]): FFProbeResult {
	return {
		streams: [{ codec_type: "video", index: 0, codec_name: "h264", width: 1280, height: 720 }],
		format: { duration: "3600", size: "1000", bit_rate: "5000" },
		chapters,
	};
}

function probeWithStreams(): FFProbeResult {
	return {
		format: { format_name: "matroska", duration: "3600", size: "1000", bit_rate: "5000" },
		streams: [
			{ codec_type: "video", index: 0, codec_name: "h264", width: 1280, height: 720 },
			{ codec_type: "audio", index: 1, codec_name: "aac", channels: 2 },
			{ codec_type: "subtitle", index: 2, codec_name: "subrip" },
		],
	};
}

function stubProbe(result: FFProbeResult): MethodStub {
	const stub = stubMethod(videoParser, "probe", () => Promise.resolve(result));
	stubs.push(stub);

	return stub;
}

async function setStoredRevision(mediaFileId: string, size: number, sourceMtimeMs: number): Promise<void> {
	await db.client().update(schema.mediaFiles).set({ size, sourceMtimeMs }).where(eq(schema.mediaFiles.id, mediaFileId));
}

beforeEach(() => {
	statsImpl = () => Promise.resolve({ size: 1000, mtimeMs: 1234, isFile: () => true });
	technicalWrites = 0;
	markerWrites = 0;
	chapterWrites = 0;
	trickplayEnqueues = 0;
	published.length = 0;
	stubs.push(
		stubMethod(mediaRepository, "replaceTechnicalData", (...args: Parameters<typeof realReplaceTechnicalData>) => {
			technicalWrites++;
			return realReplaceTechnicalData(...args);
		}),
	);
	stubs.push(
		stubMethod(mediaMarkersRepository, "replaceMarkersForMediaFile", (...args: Parameters<typeof realReplaceMarkers>) => {
			markerWrites++;
			return realReplaceMarkers(...args);
		}),
	);
	stubs.push(
		stubMethod(mediaChaptersRepository, "replaceChaptersForMediaFile", (...args: Parameters<typeof realReplaceChapters>) => {
			chapterWrites++;
			return realReplaceChapters(...args);
		}),
	);
	stubs.push(
		stubMethod(pluginEventBus, "publish", (...args: Parameters<typeof pluginEventBus.publish>) => {
			published.push({ event: args[0], payload: args[1] });
		}),
	);
	systemSettingsStore.setRuntimeValue("trickplay.enabled", false);
});

afterEach(() => {
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
	systemSettingsStore.clearRuntimeValues();
});

afterAll(() => restoreModuleMocks());

describe("technical refresh of chapters", () => {
	test("replaces stored chapters with the full probed list", async () => {
		const mediaFileId = await insertMovieMediaFile(db.client(), "/media/with-chapters.mkv");
		await mediaChaptersRepository.replaceChaptersForMediaFile(mediaFileId, [{ title: "Stale", startSeconds: 0, endSeconds: 30, index: 0 }]);
		stubProbe(
			probe([
				{ start_time: "00:01:00.000", end_time: "00:02:00.000", tags: { title: "Second" } },
				{ start_time: "00:00:00.000", end_time: "00:01:00.000", tags: { title: "First" } },
			]),
		);

		await refreshMediaFileTechnicalData(mediaFileId);

		const rows = await mediaChaptersRepository.findByMediaFileId(mediaFileId);
		expect(rows.map((row) => [row.title, row.startSeconds, row.endSeconds, row.chapterIndex])).toEqual([
			["First", 0, 60, 0],
			["Second", 60, 120, 1],
		]);
	});

	test("clears stored chapters when the file no longer has any", async () => {
		const mediaFileId = await insertMovieMediaFile(db.client(), "/media/no-chapters.mkv");
		await mediaChaptersRepository.replaceChaptersForMediaFile(mediaFileId, [{ title: "Gone", startSeconds: 0, endSeconds: 60, index: 0 }]);
		stubProbe(probe());

		await refreshMediaFileTechnicalData(mediaFileId);

		expect(await mediaChaptersRepository.findByMediaFileId(mediaFileId)).toEqual([]);
	});
});

describe("technical refresh of stream flags", () => {
	test("replaces stored audio-description and subtitle flags with the probed values", async () => {
		const mediaFileId = await insertMovieMediaFile(db.client(), "/media/flags.mkv");
		await db.client().insert(schema.mediaFileAudioStreams).values({
			mediaFileId,
			index: 0,
			codecName: "aac",
			channels: 2,
			isCommentary: true,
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
			fps: 30,
		});
		stubProbe({
			format: { format_name: "matroska", duration: "120", size: "1000", bit_rate: "5000" },
			streams: [
				{ codec_type: "video", index: 0, codec_name: "h264", width: 1280, height: 720 },
				{ codec_type: "audio", index: 1, codec_name: "aac", channels: 2, disposition: { comment: 1, visual_impaired: 0 } },
				{
					codec_type: "subtitle",
					index: 2,
					codec_name: "subrip",
					disposition: { machine_translated: 0, foreign_parts_only: 1 },
					avg_frame_rate: "0/0",
				},
			],
		});

		await refreshMediaFileTechnicalData(mediaFileId);

		const [audio] = await db
			.client()
			.select()
			.from(schema.mediaFileAudioStreams)
			.where(eq(schema.mediaFileAudioStreams.mediaFileId, mediaFileId));
		const [subtitle] = await db.client().select().from(schema.subtitles).where(eq(schema.subtitles.mediaFileId, mediaFileId));
		expect(audio?.isCommentary).toBe(true);
		expect(audio?.isVisualImpaired).toBe(false);
		expect(subtitle?.machineTranslated).toBe(false);
		expect(subtitle?.foreignPartsOnly).toBe(true);
		expect(subtitle?.fps).toBe(null);
	});
});

describe("technical refresh of unusable probes", () => {
	test("keeps stored technical data when the probe has no video stream", async () => {
		const mediaFileId = await insertMovieMediaFile(db.client(), "/media/audio-replacement.mkv");
		stubProbe({
			format: { format_name: "matroska", duration: "120", size: "1000", bit_rate: "5000" },
			streams: [{ codec_type: "audio", index: 0, codec_name: "aac", channels: 2 }],
		});

		const result = await refreshMediaFileTechnicalData(mediaFileId);

		expect(result).toEqual({ mediaFileId, skipped: true, reason: "unreadable" });
		expect({ technicalWrites, markerWrites, chapterWrites }).toEqual({ technicalWrites: 0, markerWrites: 0, chapterWrites: 0 });
	});

	test("keeps stored technical data when the probe has no duration", async () => {
		const mediaFileId = await insertMovieMediaFile(db.client(), "/media/no-duration.mkv");
		stubProbe({
			format: { format_name: "matroska", size: "1000", bit_rate: "5000" },
			streams: [{ codec_type: "video", index: 0, codec_name: "h264", width: 1280, height: 720 }],
		});

		const result = await refreshMediaFileTechnicalData(mediaFileId);

		expect(result).toEqual({ mediaFileId, skipped: true, reason: "unreadable" });
		expect({ technicalWrites, markerWrites, chapterWrites }).toEqual({ technicalWrites: 0, markerWrites: 0, chapterWrites: 0 });
	});
});

describe("technical refresh change detection", () => {
	test("returns unchanged without probing or writing when the stored size and mtime match the file", async () => {
		const mediaFileId = await insertMovieMediaFile(db.client(), "/media/unchanged.mkv");
		await setStoredRevision(mediaFileId, 1000, 1234);
		const probeStub = stubProbe(probe());

		const result = await refreshMediaFileTechnicalData(mediaFileId);

		expect(result).toEqual({ mediaFileId, skipped: true, reason: "unchanged" });
		expect(probeStub.calls).toEqual([]);
		expect({ technicalWrites, markerWrites, chapterWrites, trickplayEnqueues }).toEqual({
			technicalWrites: 0,
			markerWrites: 0,
			chapterWrites: 0,
			trickplayEnqueues: 0,
		});
		expect(published).toEqual([]);
	});

	const staleRevisions: Array<[string, number, number]> = [
		["mtime", 1000, 1000],
		["size", 900, 1234],
	];
	test.each(staleRevisions)("probes and rewrites once when the stored %s is stale", async (_field, storedSize, storedMtime) => {
		const mediaFileId = await insertMovieMediaFile(db.client(), "/media/stale.mkv");
		await setStoredRevision(mediaFileId, storedSize, storedMtime);
		const probeStub = stubProbe(probeWithStreams());
		systemSettingsStore.setRuntimeValue("trickplay.enabled", true);
		systemSettingsStore.setRuntimeValue("trickplay.autoOnRefresh", true);

		const result = await refreshMediaFileTechnicalData(mediaFileId);

		expect(result).toEqual({ mediaFileId, videoStreams: 1, audioStreams: 1, subtitles: 1 });
		expect(probeStub.calls).toHaveLength(1);
		expect({ technicalWrites, markerWrites, chapterWrites, trickplayEnqueues }).toEqual({
			technicalWrites: 1,
			markerWrites: 1,
			chapterWrites: 1,
			trickplayEnqueues: 1,
		});
		expect(published).toEqual([
			{
				event: "media.file.technical-data-updated",
				payload: { mediaFileId, size: 1000, sourceMtimeMs: 1234, audioChanged: true },
			},
		]);
		const [row] = await db
			.client()
			.select({ size: schema.mediaFiles.size, sourceMtimeMs: schema.mediaFiles.sourceMtimeMs })
			.from(schema.mediaFiles)
			.where(eq(schema.mediaFiles.id, mediaFileId));
		expect(row).toEqual({ size: 1000, sourceMtimeMs: 1234 });
	});

	test("fails with not_found for a media file that does not exist", async () => {
		await expect(refreshMediaFileTechnicalData("mf-missing")).rejects.toMatchObject({ category: "not_found", code: "entity.not_found" });
	});
});

describe("technical refresh audio detection", () => {
	test("skips without probing when size and mtime match a file with stored audio streams", async () => {
		const mediaFileId = await insertMovieMediaFile(db.client(), "/media/unchanged-audio.mkv");
		await setStoredRevision(mediaFileId, 1000, 1234);
		await db.client().insert(schema.mediaFileAudioStreams).values({
			mediaFileId,
			index: 1,
			codecName: "aac",
			channels: 2,
			language: "en",
		});
		const probeStub = stubProbe(probeWithStreams());

		const result = await refreshMediaFileTechnicalData(mediaFileId);

		expect(result).toEqual({ mediaFileId, skipped: true, reason: "unchanged" });
		expect(probeStub.calls).toEqual([]);
		expect({ technicalWrites, markerWrites, chapterWrites }).toEqual({ technicalWrites: 0, markerWrites: 0, chapterWrites: 0 });
		expect(published).toEqual([]);
	});

	test("publishes audioChanged false when the probed audio keys match the stored streams", async () => {
		const mediaFileId = await insertMovieMediaFile(db.client(), "/media/audio-match.mkv");
		await setStoredRevision(mediaFileId, 900, 1234);
		await db.client().insert(schema.mediaFileAudioStreams).values({
			mediaFileId,
			index: 1,
			codecName: "aac",
			channels: 2,
			language: "en",
		});
		stubProbe({
			format: { format_name: "matroska", duration: "3600", size: "1000", bit_rate: "5000" },
			streams: [
				{ codec_type: "video", index: 0, codec_name: "h264", width: 1280, height: 720 },
				{ codec_type: "audio", index: 1, codec_name: "aac", channels: 2, tags: { language: "en" } },
			],
		});

		const result = await refreshMediaFileTechnicalData(mediaFileId);

		expect(result).toEqual({ mediaFileId, videoStreams: 1, audioStreams: 1, subtitles: 0 });
		expect(published).toEqual([
			{
				event: "media.file.technical-data-updated",
				payload: { mediaFileId, size: 1000, sourceMtimeMs: 1234, audioChanged: false },
			},
		]);
		const [row] = await db
			.client()
			.select({ size: schema.mediaFiles.size, sourceMtimeMs: schema.mediaFiles.sourceMtimeMs })
			.from(schema.mediaFiles)
			.where(eq(schema.mediaFiles.id, mediaFileId));
		expect(row).toEqual({ size: 1000, sourceMtimeMs: 1234 });
	});

	test("publishes audioChanged true when only the stored audio language differs", async () => {
		const mediaFileId = await insertMovieMediaFile(db.client(), "/media/audio-language.mkv");
		await setStoredRevision(mediaFileId, 900, 1234);
		await db.client().insert(schema.mediaFileAudioStreams).values({
			mediaFileId,
			index: 1,
			codecName: "aac",
			channels: 2,
			language: "en",
		});
		stubProbe({
			format: { format_name: "matroska", duration: "3600", size: "1000", bit_rate: "5000" },
			streams: [
				{ codec_type: "video", index: 0, codec_name: "h264", width: 1280, height: 720 },
				{ codec_type: "audio", index: 1, codec_name: "aac", channels: 2, tags: { language: "de" } },
			],
		});

		const result = await refreshMediaFileTechnicalData(mediaFileId);

		expect(result).toEqual({ mediaFileId, videoStreams: 1, audioStreams: 1, subtitles: 0 });
		expect(published).toEqual([
			{
				event: "media.file.technical-data-updated",
				payload: { mediaFileId, size: 1000, sourceMtimeMs: 1234, audioChanged: true },
			},
		]);
	});
});
