import { afterAll, describe, expect, test } from "bun:test";

import type { DeleteFileOutcome } from "@/utils/filesystem/file.utils";

import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../tests/helpers/module-mock.helper";

// Counts the stat the delete-then-stat path paid after a refused unlink; the
// delete outcome already carries "missing", so production must not stat.
const statCalls: string[] = [];
mockModuleWithRealExports("@/utils/filesystem/file.utils", {
	getFileStats: async (path: string) => {
		statCalls.push(path);

		return null;
	},
});

const { deleteSubtitleVttArtifacts, SubtitleFileCleaner } = await import("./subtitle-file.cleaner");

afterAll(() => {
	restoreModuleMocks();
});

function createCleaner({
	subtitlesPath = "/data/subtitles",
	outcome = "deleted",
	allowedLibraryPath = true,
}: {
	subtitlesPath?: string;
	outcome?: DeleteFileOutcome;
	allowedLibraryPath?: boolean;
} = {}) {
	const deletedPaths: string[] = [];
	const cleaner = new SubtitleFileCleaner({
		deleteFile: (path) => {
			deletedPaths.push(path);

			return Promise.resolve(outcome);
		},
		getIoConcurrency: () => 4,
		subtitlesPath: () => subtitlesPath,
		isAllowedLibraryPath: () => Promise.resolve(allowedLibraryPath),
	});

	return { cleaner, deletedPaths };
}

describe("SubtitleFileCleaner", () => {
	test("deletes the extracted VTT cache file for the subtitle", async () => {
		const { cleaner, deletedPaths } = createCleaner();

		await cleaner.deleteArtifacts("sub-1", { type: "embedded", filePath: null });

		expect(deletedPaths).toEqual(["/data/subtitles/sub-1.vtt"]);
	});

	test("deletes an external source file kept under the subtitles root", async () => {
		const { cleaner, deletedPaths } = createCleaner();

		await cleaner.deleteArtifacts("sub-2", { type: "external", filePath: "/data/subtitles/movie.en.srt" });

		expect(deletedPaths).toEqual(["/data/subtitles/sub-2.vtt", "/data/subtitles/movie.en.srt"]);
	});

	test("deletes an external sidecar subtitle beside its active-library video", async () => {
		const { cleaner, deletedPaths } = createCleaner();

		await cleaner.deleteArtifacts("sub-sidecar", { type: "external", filePath: "/media/library/movie.en.srt" }, "/media/library/movie.mkv");

		expect(deletedPaths).toContain("/media/library/movie.en.srt");
	});

	test("keeps an external sidecar subtitle when its video is outside the active libraries", async () => {
		const { cleaner, deletedPaths } = createCleaner({ allowedLibraryPath: false });

		await cleaner.deleteArtifacts(
			"sub-sidecar-blocked",
			{ type: "external", filePath: "/media/library/movie.en.srt" },
			"/media/library/movie.mkv",
		);

		expect(deletedPaths).not.toContain("/media/library/movie.en.srt");
	});

	test("keeps an external file stored outside the subtitles root", async () => {
		const { cleaner, deletedPaths } = createCleaner();

		await cleaner.deleteArtifacts("sub-3", { type: "external", filePath: "/media/library/movie.en.srt" });

		expect(deletedPaths).toEqual(["/data/subtitles/sub-3.vtt"]);
	});

	test("never deletes the media file itself for an embedded subtitle", async () => {
		const { cleaner, deletedPaths } = createCleaner();

		await cleaner.deleteArtifacts("sub-4", { type: "embedded", filePath: "/media/library/movie.mkv" });

		expect(deletedPaths).toEqual(["/data/subtitles/sub-4.vtt"]);
	});

	test("deletes only the VTT cache when an external subtitle has no source path", async () => {
		const { cleaner, deletedPaths } = createCleaner();

		await cleaner.deleteArtifacts("sub-5", { type: "external", filePath: null });

		expect(deletedPaths).toEqual(["/data/subtitles/sub-5.vtt"]);
	});

	test("deleteExtractedVtt removes the cache file and nothing else", async () => {
		const { cleaner, deletedPaths } = createCleaner();

		await cleaner.deleteExtractedVtt("sub-6");

		expect(deletedPaths).toEqual(["/data/subtitles/sub-6.vtt"]);
	});

	test("deleteExtractedVtt removes the legacy, path-keyed and sidecar renditions of the video", async () => {
		const { cleaner, deletedPaths } = createCleaner();

		await cleaner.deleteExtractedVtt("sub-7", "/media/Movies/movie.mkv");

		expect(deletedPaths).toEqual([
			"/data/subtitles/sub-7.vtt",
			"/data/subtitles/by-path/bf/bf6f1a2faebc629f714a91b7177ce4d848ef66bc03affd5ed7d06402c55b1d28/sub-7.vtt",
			"/media/Movies/.reelvault-subtitles/sub-7.vtt",
		]);
	});

	test("refuses a subtitle id that would leave the subtitles root", async () => {
		const { cleaner, deletedPaths } = createCleaner();

		await cleaner.deleteExtractedVtt("../../etc/passwd");

		expect(deletedPaths).toEqual([]);
	});

	test("attempts every location when the files are already gone", async () => {
		const { cleaner, deletedPaths } = createCleaner({ outcome: "missing" });

		await cleaner.deleteArtifacts("sub-missing", { type: "external", filePath: "/data/subtitles/movie.en.srt" }, "/media/Movies/movie.mkv");

		expect(deletedPaths).toEqual([
			"/data/subtitles/sub-missing.vtt",
			"/data/subtitles/by-path/bf/bf6f1a2faebc629f714a91b7177ce4d848ef66bc03affd5ed7d06402c55b1d28/sub-missing.vtt",
			"/media/Movies/.reelvault-subtitles/sub-missing.vtt",
			"/data/subtitles/movie.en.srt",
		]);
	});

	test("a failing rendition delete rejects with the underlying error", async () => {
		const failure = new Error("disk gone");
		const cleaner = new SubtitleFileCleaner({
			deleteFile: (path) => (path.includes("by-path") ? Promise.reject(failure) : Promise.resolve("deleted")),
			getIoConcurrency: () => 4,
			subtitlesPath: () => "/data/subtitles",
			isAllowedLibraryPath: () => Promise.resolve(true),
		});

		await expect(cleaner.deleteArtifacts("sub-err", { type: "embedded", filePath: null }, "/media/Movies/movie.mkv")).rejects.toBe(failure);
	});
});

describe("deleteSubtitleVttArtifacts outcomes", () => {
	test("an already-missing rendition counts as removed and is not stat'ed", async () => {
		statCalls.length = 0;

		const removed = await deleteSubtitleVttArtifacts({
			subtitlesRoot: "/data/subtitles",
			subtitleId: "sub-gone",
			mediaFilePath: "/media/Movies/movie.mkv",
			deleteFile: () => Promise.resolve("missing"),
		});

		expect(removed).toBeTrue();
		expect(statCalls).toEqual([]);
	});

	test("a refused unlink keeps the rendition reported as not removed", async () => {
		const removed = await deleteSubtitleVttArtifacts({
			subtitlesRoot: "/data/subtitles",
			subtitleId: "sub-blocked",
			mediaFilePath: "/media/Movies/movie.mkv",
			deleteFile: () => Promise.resolve("failed"),
		});

		expect(removed).toBeFalse();
	});
});
