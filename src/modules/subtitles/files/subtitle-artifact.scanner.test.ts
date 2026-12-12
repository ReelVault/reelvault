import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createDirectory, removeTree } from "@/utils/filesystem/directory.utils";
import { hasCachedSubtitleVtt, hasSidecarCachedSubtitleVtt, scanSubtitleVttArtifacts } from "./subtitle-artifact.scanner";
import { subtitleVttPathFor } from "./subtitle-storage.utils";

let workDir = "";
let subtitlesRoot = "";
let libraryRoot = "";
let mediaFilePath = "";

beforeEach(async () => {
	workDir = await mkdtemp(join(tmpdir(), "reelvault-subtitle-artifacts-"));
	subtitlesRoot = join(workDir, "subtitles");
	libraryRoot = join(workDir, "library");
	mediaFilePath = join(libraryRoot, "movie.mkv");
});

afterEach(async () => {
	await removeTree(workDir);
});

async function writeArtifact(path: string): Promise<void> {
	await createDirectory(dirname(path));
	await Bun.write(path, "WEBVTT\n");
}

describe("extracted subtitle artifact scan", () => {
	test("reads the legacy root, the path-keyed tree and the sidecar folder but not uploaded subtitles", async () => {
		const legacy = join(subtitlesRoot, "legacy.vtt");
		const pathKeyed = subtitleVttPathFor("global", mediaFilePath, "global", subtitlesRoot);
		const sidecar = subtitleVttPathFor("sidecar", mediaFilePath, "sidecar");
		const uploaded = join(subtitlesRoot, "by-upload", "ab", "hash", "upload.vtt");
		await writeArtifact(legacy);
		await writeArtifact(pathKeyed);
		await writeArtifact(sidecar);
		await writeArtifact(uploaded);

		const files = await scanSubtitleVttArtifacts(subtitlesRoot, [libraryRoot]);

		expect(files.map((file) => file.filePath).toSorted()).toEqual([legacy, pathKeyed, sidecar].toSorted());
	});

	test("recognises a rendition cached under the path-keyed tree or beside the video", async () => {
		const pathKeyed = subtitleVttPathFor("global", mediaFilePath, "global", subtitlesRoot);
		const sidecar = subtitleVttPathFor("sidecar", mediaFilePath, "sidecar");
		await writeArtifact(pathKeyed);
		await writeArtifact(sidecar);

		expect(await hasCachedSubtitleVtt(subtitlesRoot, "global", mediaFilePath)).toBeTrue();
		expect(await hasCachedSubtitleVtt(subtitlesRoot, "sidecar", mediaFilePath)).toBeTrue();
		expect(await hasCachedSubtitleVtt(subtitlesRoot, "missing", mediaFilePath)).toBeFalse();
	});

	test("the sidecar probe finds a nested sidecar the scan roots cannot cover", async () => {
		const nestedMediaPath = join(libraryRoot, "movies", "movie.mkv");
		const sidecar = subtitleVttPathFor("sidecar", nestedMediaPath, "sidecar");
		const pathKeyed = subtitleVttPathFor("global", nestedMediaPath, "global", subtitlesRoot);
		await writeArtifact(sidecar);
		await writeArtifact(pathKeyed);

		// The scan sees only the central copy; the nested sidecar is invisible to it.
		const files = await scanSubtitleVttArtifacts(subtitlesRoot, [libraryRoot]);
		expect(files.map((file) => file.filePath)).toEqual([pathKeyed]);

		expect(await hasSidecarCachedSubtitleVtt(subtitlesRoot, "sidecar", nestedMediaPath)).toBeTrue();
		expect(await hasSidecarCachedSubtitleVtt(subtitlesRoot, "global", nestedMediaPath)).toBeFalse();
		expect(await hasSidecarCachedSubtitleVtt(subtitlesRoot, "missing", nestedMediaPath)).toBeFalse();
	});
});
