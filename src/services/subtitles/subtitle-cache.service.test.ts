import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	computeSubtitlePathKey,
	resolveSubtitleDirectory,
	SUBTITLE_MANIFEST_FILE,
	serializeSubtitleManifest,
	subtitleVttPathFor,
} from "@/modules/subtitles/subtitle-storage.utils";
import { getFileStats } from "@/utils/file.utils";
import { adoptCachedSubtitleVtt } from "./subtitle-cache.service";

let libraryRoot = "";
let mediaFilePath = "";
let cacheDirectory = "";

beforeEach(async () => {
	libraryRoot = await mkdtemp(join(tmpdir(), "rv-subtitle-cache-"));
	mediaFilePath = join(libraryRoot, "movie.mkv");
	await writeFile(mediaFilePath, "source-bytes");
	cacheDirectory = resolveSubtitleDirectory("global", mediaFilePath);
	await mkdir(cacheDirectory, { recursive: true });
});

afterEach(async () => {
	await rm(libraryRoot, { recursive: true, force: true });
	await rm(cacheDirectory, { recursive: true, force: true });
});

async function writeCacheForCurrentSource(): Promise<void> {
	const stats = await getFileStats(mediaFilePath);
	if (!stats) throw new Error("Expected the fixture video to exist");
	await writeFile(join(cacheDirectory, "old-sub.vtt"), "WEBVTT\n\nhello");
	await writeFile(
		join(cacheDirectory, SUBTITLE_MANIFEST_FILE),
		serializeSubtitleManifest({
			version: 1,
			pathKey: computeSubtitlePathKey(mediaFilePath),
			filePath: mediaFilePath,
			size: stats.size,
			mtimeMs: stats.mtimeMs,
			renditions: [{ subtitleId: "old-sub", streamIndex: 2, fileName: "old-sub.vtt" }],
		}),
	);
}

describe("adoptCachedSubtitleVtt", () => {
	test("reuses a cached rendition under the new subtitle id", async () => {
		await writeCacheForCurrentSource();

		const adoptedPath = await adoptCachedSubtitleVtt({ mediaFilePath, streamIndex: 2, subtitleId: "new-sub" });

		expect(adoptedPath).toBe(subtitleVttPathFor("global", mediaFilePath, "new-sub"));
		expect(await Bun.file(adoptedPath ?? "").text()).toBe("WEBVTT\n\nhello");
	});

	test("regenerates when the source file changed", async () => {
		await writeCacheForCurrentSource();
		await writeFile(mediaFilePath, "source-bytes-with-more-content");

		expect(await adoptCachedSubtitleVtt({ mediaFilePath, streamIndex: 2, subtitleId: "new-sub" })).toBeUndefined();
	});
});
