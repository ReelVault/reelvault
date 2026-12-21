import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { createDirectory, removeTree } from "@/utils/filesystem/directory.utils";

import { hasCachedSubtitleVtt, hasSidecarCachedSubtitleVtt, scanSubtitleVttArtifacts } from "./subtitle-artifact.scanner";
import { createSubtitleVttLocationResolver, subtitleSidecarDirectory, subtitleVttPathFor } from "./subtitle-storage.utils";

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

function sidecarLocation(mediaPath: string, subtitleId: string) {
	const location = createSubtitleVttLocationResolver(subtitlesRoot, mediaPath).locationsFor(subtitleId).sidecar;
	if (!location) throw new Error("Expected a sidecar location for the fixture video");

	return location;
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

		const files = await scanSubtitleVttArtifacts(subtitlesRoot, [subtitleSidecarDirectory(mediaFilePath)]);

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

	test("the scan covers the nested sidecar folder it is handed, and the probe finds one it was not handed", async () => {
		const nestedMediaPath = join(libraryRoot, "movies", "movie.mkv");
		const sidecar = subtitleVttPathFor("sidecar", nestedMediaPath, "sidecar");
		const pathKeyed = subtitleVttPathFor("global", nestedMediaPath, "global", subtitlesRoot);
		await writeArtifact(sidecar);
		await writeArtifact(pathKeyed);

		// Handed only the library-root folder, the scan sees only the central copy.
		const rootOnly = await scanSubtitleVttArtifacts(subtitlesRoot, [subtitleSidecarDirectory(join(libraryRoot, "movie.mkv"))]);
		expect(rootOnly.map((file) => file.filePath)).toEqual([pathKeyed]);

		// Handed the folder beside the nested video, the scan sees its sidecar too.
		const withNested = await scanSubtitleVttArtifacts(subtitlesRoot, [subtitleSidecarDirectory(nestedMediaPath)]);
		expect(withNested.map((file) => file.filePath).toSorted()).toEqual([pathKeyed, sidecar].toSorted());

		expect(await hasSidecarCachedSubtitleVtt(sidecarLocation(nestedMediaPath, "sidecar"))).toBeTrue();
		expect(await hasSidecarCachedSubtitleVtt(sidecarLocation(nestedMediaPath, "global"))).toBeFalse();
		expect(await hasSidecarCachedSubtitleVtt(sidecarLocation(nestedMediaPath, "missing"))).toBeFalse();
	});

	test("refuses a sidecar location that escapes the sidecar folder", async () => {
		const nestedMediaPath = join(libraryRoot, "movies", "movie.mkv");
		await writeArtifact(join(libraryRoot, "movies", "escape.vtt"));

		expect(await hasSidecarCachedSubtitleVtt(sidecarLocation(nestedMediaPath, "../escape"))).toBeFalse();
	});

	test("does not count a directory standing where a rendition file would be", async () => {
		const nestedMediaPath = join(libraryRoot, "movies", "movie.mkv");
		await createDirectory(subtitleVttPathFor("sidecar", nestedMediaPath, "sidecar"));

		expect(await hasSidecarCachedSubtitleVtt(sidecarLocation(nestedMediaPath, "sidecar"))).toBeFalse();
		expect(await hasCachedSubtitleVtt(subtitlesRoot, "sidecar", nestedMediaPath)).toBeFalse();
	});

	test("returns every artifact when the scan cap is at their total size", async () => {
		const one = join(subtitlesRoot, "one.vtt");
		const two = join(subtitlesRoot, "two.vtt");
		await writeArtifact(one);
		await writeArtifact(two);

		const files = await scanSubtitleVttArtifacts(subtitlesRoot, [], undefined, 14);

		expect(files.map((file) => file.filePath).toSorted()).toEqual([one, two].toSorted());
		expect(files.map((file) => file.size)).toEqual([7, 7]);
	});

	test("stops returning artifacts once the scan cap is reached", async () => {
		for (const name of ["one.vtt", "two.vtt", "three.vtt", "four.vtt", "five.vtt"]) await writeArtifact(join(subtitlesRoot, name));

		const files = await scanSubtitleVttArtifacts(subtitlesRoot, [], undefined, 14);

		expect(files).toHaveLength(2);
		expect(files.map((file) => file.size)).toEqual([7, 7]);
	});
});
