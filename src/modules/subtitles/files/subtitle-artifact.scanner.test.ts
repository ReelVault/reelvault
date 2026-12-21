import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
	createDirectory,
	directoryExists as actualDirectoryExists,
	removeTree,
	scanFilesWithStats as actualScanFilesWithStats,
} from "@/utils/filesystem/directory.utils";

import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../tests/helpers/module-mock.helper";

// Captured before the mocks land: a wrapper that called back into the module it
// replaces would recurse. The wrappers only count, then run the real function.
const realDirectoryExists = actualDirectoryExists;
const realScanFilesWithStats = actualScanFilesWithStats;
const scanCalls = { directoryExists: 0, scanFilesWithStats: 0 };
mockModuleWithRealExports("@/utils/filesystem/directory.utils", {
	directoryExists: (path: string) => {
		scanCalls.directoryExists++;

		return realDirectoryExists(path);
	},
	scanFilesWithStats: (...args: Parameters<typeof realScanFilesWithStats>) => {
		scanCalls.scanFilesWithStats++;

		return realScanFilesWithStats(...args);
	},
});

const { hasSidecarCachedSubtitleVtt, scanSubtitleCacheArtifacts, scanSubtitleVttArtifacts } = await import("./subtitle-artifact.scanner");
const { createSubtitleVttLocationResolver, subtitleSidecarDirectory, subtitleVttPathFor } = await import("./subtitle-storage.utils");

afterAll(() => {
	restoreModuleMocks();
});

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

const ABANDONED_TEMP_SUFFIX = ".vtt.123e4567-e89b-12d3-a456-426614174000.tmp";
const ABANDONED_MANIFEST_TEMP = "manifest.json.123e4567-e89b-12d3-a456-426614174000.tmp";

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

	test("one walk partitions renditions from abandoned temporaries", async () => {
		const rendition = join(subtitlesRoot, "one.vtt");
		const uppercaseRendition = join(subtitlesRoot, "two.VTT");
		const abandonedCopy = join(subtitlesRoot, `one${ABANDONED_TEMP_SUFFIX}`);
		const abandonedManifest = join(subtitlesRoot, ABANDONED_MANIFEST_TEMP);
		const unrelatedTemp = join(subtitlesRoot, "user-note.tmp");
		for (const path of [rendition, uppercaseRendition, abandonedCopy, abandonedManifest, unrelatedTemp]) await writeArtifact(path);

		const { renditions, temporaryFiles } = await scanSubtitleCacheArtifacts(subtitlesRoot, []);

		expect(renditions.map((file) => file.filePath).toSorted()).toEqual([uppercaseRendition, rendition].toSorted());
		expect(temporaryFiles.map((file) => file.filePath).toSorted()).toEqual([abandonedCopy, abandonedManifest].toSorted());
	});

	test("walks each cache root once for both artifact kinds", async () => {
		await createDirectory(subtitlesRoot);
		await createDirectory(join(subtitlesRoot, "by-path"));
		const sidecarDirectories: string[] = [];
		for (let index = 0; index < 3; index++) {
			const sidecar = join(libraryRoot, `show-${index}`, ".reelvault-subtitles");
			await writeArtifact(join(sidecar, `sub-${index}.vtt`));
			await writeArtifact(join(sidecar, `sub-${index}${ABANDONED_TEMP_SUFFIX}`));
			sidecarDirectories.push(sidecar);
		}
		scanCalls.directoryExists = 0;
		scanCalls.scanFilesWithStats = 0;

		await scanSubtitleCacheArtifacts(subtitlesRoot, sidecarDirectories);

		// The central root, the path-keyed tree and the three sidecar folders: one
		// existence probe and one walk each. A second pass per extension doubles both.
		expect(scanCalls).toEqual({ directoryExists: 5, scanFilesWithStats: 5 });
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
