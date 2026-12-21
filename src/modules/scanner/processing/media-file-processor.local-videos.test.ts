import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";

import type { FFProbeResult } from "@/integrations/ffprobe/ffprobe.types";
import { videoParser } from "@/modules/scanner/probe/video-parser.service";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { findProgressUpdateData, upsertProgress } from "@/repositories/playback/progress.repository";
import { getFileStats as actualGetFileStats } from "@/utils/filesystem/file.utils";

import { type MethodStub, stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../tests/helpers/module-mock.helper";
import {
	insertLibraries,
	insertProfiles,
	insertVerifiedUser,
	insertWatchedHistory,
	selectMetadata,
	selectMetadataProviders,
	selectWatchedHistory,
} from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { createMediaFileProcessor, type MetadataCheckInput, type MetadataMatcher } from "./media-file.processor";

const realGetFileStats = actualGetFileStats;
let getFileStatsImpl: (path: string) => Promise<unknown> = realGetFileStats;
mockModuleWithRealExports("@/utils/filesystem/file.utils", {
	getFileStats: (path: string) => getFileStatsImpl(path),
});

const db = useTestDatabase();
const stubs: MethodStub[] = [];
let checkMetadataCalls: MetadataCheckInput[] = [];

const metadataMatcher: MetadataMatcher = {
	checkMetadata(input) {
		checkMetadataCalls.push(input);

		return Promise.resolve({ metadataId: "provider-meta", movieId: "provider-movie", episodeId: null });
	},
};

const processor = createMediaFileProcessor(metadataMatcher);
const validProbe: FFProbeResult = {
	streams: [{ codec_type: "video", index: 0, codec_name: "h264", width: 1920, height: 1080 }],
	format: { duration: "90.000", bit_rate: "1000000" },
};

beforeEach(() => {
	checkMetadataCalls = [];
	getFileStatsImpl = () => Promise.resolve({ size: 12_345, mtimeMs: 1234.7 });
	stubs.push(stubMethod(videoParser, "probe", () => Promise.resolve(validProbe)));
});

afterEach(() => {
	getFileStatsImpl = realGetFileStats;
	for (const stub of stubs.splice(0).toReversed()) stub.restore();
});

afterAll(() => {
	restoreModuleMocks();
});

async function localLibraryId(): Promise<string> {
	const [library] = await insertLibraries(db.client(), { name: "Home videos", type: "local_videos" });
	if (!library) throw new Error("Expected the local library insert to return a row");

	return library.id;
}

test("a local video in a folder becomes a title named after the folder", async () => {
	const result = await processor.process("local_video", "/media/home/Wedding/clip01.mkv", true, {
		libraryPaths: ["/media/home"],
	});

	expect(result).toMatchObject({ fileName: "clip01.mkv", episodeId: null, size: 12_345 });
	expect(await selectMetadata(db.client())).toMatchObject([{ title: "Wedding", type: "movie", releaseDate: "", hasPoster: false }]);
	expect(await selectMetadataProviders(db.client())).toEqual([]);
	expect(checkMetadataCalls).toEqual([]);
});

test("mixed extensions in separate folders become separate titles without provider calls", async () => {
	const results = await Promise.all([
		processor.process("local_video", "/media/home/Wedding/clip.mkv", true, { libraryPaths: ["/media/home"] }),
		processor.process("local_video", "/media/home/Rome/holiday.mp4", true, { libraryPaths: ["/media/home"] }),
	]);

	expect(new Set(results.map((result) => (result && "metadataId" in result ? result.metadataId : null))).size).toBe(2);
	expect((await selectMetadata(db.client())).map((row) => row.title).toSorted()).toEqual(["Rome", "Wedding"]);
	expect(checkMetadataCalls).toEqual([]);
});

test("a re-scan reuses the title and skips a file that already has a media row", async () => {
	const path = "/media/home/Wedding/clip01.mkv";
	const first = await processor.process("local_video", path, true, { libraryPaths: ["/media/home"] });
	const second = await processor.process("local_video", path, true, { libraryPaths: ["/media/home"] });
	expect(first && "metadataId" in first ? first.metadataId : null).toBe(second && "metadataId" in second ? second.metadataId : null);
	expect(await selectMetadata(db.client())).toHaveLength(1);

	const libraryId = await localLibraryId();
	if (!first || "skipReason" in first) throw new Error("Expected a processed local video");
	const { automaticMarkers, chapters, ...createData } = first;
	await mediaRepository.createWithStreams({ libraryId, ...createData });

	await expect(processor.process("local_video", path, false, { libraryPaths: ["/media/home"] })).resolves.toBeNull();
	expect(await selectMetadata(db.client())).toHaveLength(1);
});

test("a local video keeps playback progress, resume and watched history", async () => {
	await insertVerifiedUser(db.client(), "user-1", "Owner");
	await insertProfiles(db.client(), { id: "profile-1", userId: "user-1", name: "Main" });
	const libraryId = await localLibraryId();
	const result = await processor.process("local_video", "/media/home/Rome/holiday.mp4", true, {
		libraryPaths: ["/media/home"],
	});
	if (!result || "skipReason" in result) throw new Error("Expected a processed local video");
	const { automaticMarkers, chapters, ...createData } = result;
	const { mediaFile } = await mediaRepository.createWithStreams({ libraryId, ...createData });

	await upsertProgress({
		profileId: "profile-1",
		fileId: mediaFile.id,
		position: 42,
		duration: 90,
		completed: false,
	});
	await insertWatchedHistory(db.client(), {
		profileId: "profile-1",
		mediaFileId: mediaFile.id,
		isFullWatch: false,
		watchedAt: new Date("2026-01-02T12:00:00.000Z"),
	});

	expect((await findProgressUpdateData(mediaFile.id, "profile-1")).existingProgress).toMatchObject({
		position: 42,
		completed: false,
	});
	expect(await selectWatchedHistory(db.client())).toMatchObject([
		{ profileId: "profile-1", mediaFileId: mediaFile.id, isFullWatch: false },
	]);
	expect(checkMetadataCalls).toEqual([]);
});
