import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdirSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import {
	removeTreeSync,
	scanFilesDetailed as actualScanFilesDetailed,
	scanFilesWithStatsDetailed as actualScanFilesWithStatsDetailed,
} from "@/utils/filesystem/directory.utils";

import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../tests/helpers/module-mock.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { fileScannerService, isIgnoredFixedPath, isIgnoredRelativePath, matchesIgnorePattern } from "./file.scanner";

// The scanner resolves path policies from the database; give it a migrated DB.
useTestDatabase();

// The mock replaces the module, so the real implementations are captured before
// it lands: a mock that called back into the module it replaces would recurse.
const realScanFilesDetailed = actualScanFilesDetailed;
const realScanFilesWithStatsDetailed = actualScanFilesWithStatsDetailed;

// Synthetic glob entries let a test drive the ignore/resolve pass with paths
// no real walk returns (dot segments, trailing separators, backslashes).
let syntheticScanFiles: readonly string[] | undefined;

// One root whose walk rejects, for the root-failure case: the synthetic error
// identity is the expected rejection, never a message match.
let failingScanPath: string | undefined;
const syntheticRootFailure = new Error("synthetic root scan failure");

async function scanSyntheticEntries(entries: readonly string[], root = "/media/library"): Promise<string[]> {
	syntheticScanFiles = entries;
	try {
		return await fileScannerService.scan({ paths: [root], extensions: [".mkv", ".mp4"] });
	} finally {
		syntheticScanFiles = undefined;
	}
}

mockModuleWithRealExports("@/utils/filesystem/directory.utils", {
	scanFilesDetailed: (...args: Parameters<typeof realScanFilesDetailed>) => {
		if (args[0] === failingScanPath) return Promise.reject(syntheticRootFailure);

		return syntheticScanFiles
			? Promise.resolve({ entries: [...syntheticScanFiles], incomplete: false, walkFailed: false })
			: realScanFilesDetailed(...args);
	},
	scanFilesWithStatsDetailed: realScanFilesWithStatsDetailed,
});

let root: string;

beforeAll(() => {
	root = join(tmpdir(), `reelvault-file-scanner-${crypto.randomUUID()}`);
	mkdirSync(join(root, "nested", "deeper"), { recursive: true });
	writeFileSync(join(root, "movie.mkv"), "x");
	writeFileSync(join(root, "sample.mkv"), "x");
	writeFileSync(join(root, "note.txt"), "x");
	writeFileSync(join(root, "nested", "episode.mp4"), "x");
	writeFileSync(join(root, "nested", "deeper", "extra.avi"), "x");
});

afterAll(() => {
	removeTreeSync(root);
	// The next test file must get the real module back.
	restoreModuleMocks();
});

describe("FileScannerService.scan", () => {
	test("scans recursively, filters by extension and skips sample files", async () => {
		const files = await fileScannerService.scan({ paths: [root], extensions: [".mkv", ".mp4", ".avi"] });

		expect(files.map((file) => basename(file)).toSorted()).toEqual(["episode.mp4", "extra.avi", "movie.mkv"]);
	});

	test("respects maxDepth", async () => {
		const shallow = await fileScannerService.scan({ paths: [root], extensions: [".mkv", ".mp4", ".avi"], maxDepth: 1 });

		expect(shallow).toEqual([join(root, "movie.mkv")]);
	});

	test("merges results across overlapping roots without duplicates", async () => {
		const files = await fileScannerService.scan({ paths: [root, join(root, "nested")], extensions: [".mkv"] });

		expect(files).toEqual([join(root, "movie.mkv")]);
	});

	test("admits every file across disjoint roots", async () => {
		const secondRoot = join(tmpdir(), `reelvault-file-scanner-second-${crypto.randomUUID()}`);
		mkdirSync(join(secondRoot, "season"), { recursive: true });
		try {
			writeFileSync(join(secondRoot, "other.mkv"), "x");
			writeFileSync(join(secondRoot, "season", "clip.mp4"), "x");

			const files = await fileScannerService.scan({ paths: [root, secondRoot], extensions: [".mkv", ".mp4", ".avi"] });

			expect(files.toSorted()).toEqual(
				[
					join(root, "movie.mkv"),
					join(root, "nested", "episode.mp4"),
					join(root, "nested", "deeper", "extra.avi"),
					join(secondRoot, "other.mkv"),
					join(secondRoot, "season", "clip.mp4"),
				].toSorted(),
			);
		} finally {
			removeTreeSync(secondRoot);
		}
	});

	test("admits the same file under both lexical roots when roots overlap through a symlink", async () => {
		const base = join(tmpdir(), `reelvault-file-scanner-link-${crypto.randomUUID()}`);
		const realRoot = join(base, "real");
		const linkRoot = join(base, "link");
		mkdirSync(realRoot, { recursive: true });
		try {
			writeFileSync(join(realRoot, "movie.mkv"), "x");
			symlinkSync(realRoot, linkRoot, "dir");

			const files = await fileScannerService.scan({ paths: [realRoot, linkRoot], extensions: [".mkv"] });

			expect(files.toSorted()).toEqual([join(realRoot, "movie.mkv"), join(linkRoot, "movie.mkv")].toSorted());
		} finally {
			removeTreeSync(base);
		}
	});

	test("skips a root that does not exist and admits the other roots' files", async () => {
		const files = await fileScannerService.scan({
			paths: [root, join(root, "missing-root")],
			extensions: [".mkv", ".mp4", ".avi"],
		});

		expect(files.map((file) => basename(file)).toSorted()).toEqual(["episode.mp4", "extra.avi", "movie.mkv"]);
	});

	test("rejects the whole scan when one root's walk fails", async () => {
		failingScanPath = "/media/failing";
		try {
			await expect(fileScannerService.scan({ paths: [root, "/media/failing"], extensions: [".mkv"] })).rejects.toBe(syntheticRootFailure);
		} finally {
			failingScanPath = undefined;
		}
	});

	test("rejects with the abort reason instead of returning roots that already finished", async () => {
		const abortReason = new Error("scan cancelled for test");
		const controller = new AbortController();
		const pending = fileScannerService.scan({ paths: [root], extensions: [".mkv"], signal: controller.signal });
		controller.abort(abortReason);

		await expect(pending).rejects.toBe(abortReason);
	});
});

describe("FileScannerService.scanWithStats", () => {
	test("returns resolved paths with size and mtime", async () => {
		const target = join(root, "movie.mkv");
		utimesSync(target, new Date(1_700_000_000_000), new Date(1_700_000_000_000));

		const entries = await fileScannerService.scanWithStats({ paths: [root], extensions: [".mkv"] });

		expect(entries).toHaveLength(1);
		const entry = entries[0];
		if (!entry) throw new Error("Expected one scanned entry");

		expect(entry.filePath).toBe(target);
		expect(entry.size).toBe(1);
		expect(entry.mtimeMs).toBe(1_700_000_000_000);
	});

	test("keeps one stats entry with the file's size and mtime when roots overlap", async () => {
		const overlapRoot = join(tmpdir(), `reelvault-file-scanner-overlap-${crypto.randomUUID()}`);
		mkdirSync(join(overlapRoot, "nested"), { recursive: true });
		try {
			const target = join(overlapRoot, "nested", "episode.mkv");
			writeFileSync(target, "video");
			const fixedTime = new Date(1_700_000_000_000);
			utimesSync(target, fixedTime, fixedTime);

			const entries = await fileScannerService.scanWithStats({ paths: [overlapRoot, join(overlapRoot, "nested")], extensions: [".mkv"] });

			expect(entries).toEqual([{ filePath: target, size: 5, mtimeMs: 1_700_000_000_000 }]);
		} finally {
			removeTreeSync(overlapRoot);
		}
	});

	test("merges every file when the walk spans multiple stat batches", async () => {
		// Its own root: writing 513 files under the shared one changes what every other scan sees.
		const batchRoot = join(tmpdir(), `reelvault-file-scanner-batches-${crypto.randomUUID()}`);
		mkdirSync(batchRoot, { recursive: true });
		try {
			for (let index = 0; index < 513; index++) writeFileSync(join(batchRoot, `movie-${index}.mkv`), "x");

			const entries = await fileScannerService.scanWithStats({ paths: [batchRoot], extensions: [".mkv"] });

			expect(entries).toHaveLength(513);
			expect(new Set(entries.map((entry) => entry.filePath)).size).toBe(513);
		} finally {
			removeTreeSync(batchRoot);
		}
	});
});

describe("isIgnoredRelativePath", () => {
	test("ignores paths with real hidden segments", () => {
		expect(isIgnoredRelativePath(".git/movie.mp4")).toBe(true);
		expect(isIgnoredRelativePath(".hidden/movie.mp4")).toBe(true);
		expect(isIgnoredRelativePath(".thumbnails/poster.jpg")).toBe(true);
		expect(isIgnoredRelativePath(".hidden.mp4")).toBe(true);
		expect(isIgnoredRelativePath("nested/.hidden/movie.mp4")).toBe(true);
	});

	test("does not ignore names beginning with two dots", () => {
		expect(isIgnoredRelativePath("..foo.mp4")).toBe(false);
		expect(isIgnoredRelativePath(".._.._traversal-name.mp4")).toBe(false);
		expect(isIgnoredRelativePath("..foo/movie.mp4")).toBe(false);
		expect(isIgnoredRelativePath("nested/..foo.mp4")).toBe(false);
	});

	test("ignores exact dot segments as traversal markers", () => {
		expect(isIgnoredRelativePath(".")).toBe(true);
		expect(isIgnoredRelativePath("..")).toBe(true);
		expect(isIgnoredRelativePath("../movie.mp4")).toBe(true);
		expect(isIgnoredRelativePath("nested/../movie.mp4")).toBe(true);
	});

	test("applies the same segment rules behind backslashes", () => {
		expect(isIgnoredRelativePath(String.raw`.hidden\movie.mp4`)).toBe(true);
		expect(isIgnoredRelativePath(String.raw`nested\.hidden\movie.mp4`)).toBe(true);
		expect(isIgnoredRelativePath(String.raw`..\movie.mp4`)).toBe(true);
		expect(isIgnoredRelativePath(String.raw`.\movie.mp4`)).toBe(true);
		expect(isIgnoredRelativePath(String.raw`..foo\movie.mp4`)).toBe(false);
		expect(isIgnoredRelativePath(String.raw`nested\..foo.mp4`)).toBe(false);
	});

	test("ignores temporary and partial-download suffixes on any segment", () => {
		expect(isIgnoredRelativePath("movie.mkv~")).toBe(true);
		expect(isIgnoredRelativePath("movie.tmp")).toBe(true);
		expect(isIgnoredRelativePath("nested/movie.part")).toBe(true);
		expect(isIgnoredRelativePath("clip.crdownload")).toBe(true);
		expect(isIgnoredRelativePath("dir~/movie.mkv")).toBe(true);
	});

	test("does not ignore uppercase temporary suffixes", () => {
		expect(isIgnoredRelativePath("movie.TMP")).toBe(false);
		expect(isIgnoredRelativePath("movie.PART")).toBe(false);
		expect(isIgnoredRelativePath("attempt.mkv")).toBe(false);
	});

	test("does not ignore empty segments or trailing separators", () => {
		expect(isIgnoredRelativePath("")).toBe(false);
		expect(isIgnoredRelativePath("/")).toBe(false);
		expect(isIgnoredRelativePath("nested//movie.mp4")).toBe(false);
		expect(isIgnoredRelativePath("movie.mp4/")).toBe(false);
		expect(isIgnoredRelativePath("nested/./movie.mp4")).toBe(true);
	});
});

describe("isIgnoredFixedPath", () => {
	test("ignores sample files in any letter case", () => {
		expect(isIgnoredFixedPath("sample.mkv")).toBe(true);
		expect(isIgnoredFixedPath("nested/sample.mkv")).toBe(true);
		expect(isIgnoredFixedPath("nested/SAMPLE.MP4")).toBe(true);
		expect(isIgnoredFixedPath("Sample.Mp4")).toBe(true);
		expect(isIgnoredFixedPath("sample.mkv/")).toBe(true);
	});

	test("does not ignore names that merely resemble sample files", () => {
		expect(isIgnoredFixedPath("sample2.mkv")).toBe(false);
		expect(isIgnoredFixedPath("samples.mkv")).toBe(false);
		expect(isIgnoredFixedPath("xsample.mkv")).toBe(false);
		expect(isIgnoredFixedPath("sample.")).toBe(false);
		expect(isIgnoredFixedPath("sample.m-kv")).toBe(false);
		expect(isIgnoredFixedPath("sample.mkv/extra.mkv")).toBe(false);
		expect(isIgnoredFixedPath("movie.mkv")).toBe(false);
	});
});

describe("FileScannerService.scan ignore pass", () => {
	test("resolves dot segments and repeated separators in globbed paths without ignoring the file", async () => {
		const files = await scanSyntheticEntries([
			"/media/library/./dotseg.mkv",
			"/media/library/sub/../dotdot.mkv",
			"/media/library/sub/.hidden/../popped.mkv",
			"/media/library//double.mkv",
			"/media/library/trailing.mkv/",
			"/media/library/nested/episode.mkv",
			"/media/library/movie.mkv",
		]);

		expect(files).toEqual([
			"/media/library/dotseg.mkv",
			"/media/library/dotdot.mkv",
			"/media/library/sub/popped.mkv",
			"/media/library/double.mkv",
			"/media/library/trailing.mkv",
			"/media/library/nested/episode.mkv",
			"/media/library/movie.mkv",
		]);
	});

	test("excludes hidden, sample and temporary names the glob already admitted", async () => {
		const files = await scanSyntheticEntries([
			"/media/library/movie.mkv",
			"/media/library/sample.mkv",
			"/media/library/nested/SAMPLE.MP4",
			"/media/library/.hidden/movie.mkv",
			"/media/library/nested/.hidden.mp4",
			"/media/library/..foo/movie.mkv",
			"/media/library/clip.mkv~",
			"/media/library/clip.part.mkv.part",
			"/media/library/UPPER.TMP",
			"/media/library/nested/movie.crdownload",
			String.raw`/media/library/dir\sample.mkv`,
			String.raw`/media/library/back\slash.mkv`,
			String.raw`/media/library/..\escape.mkv`,
		]);

		expect(files).toEqual([
			"/media/library/movie.mkv",
			"/media/library/..foo/movie.mkv",
			"/media/library/UPPER.TMP",
			String.raw`/media/library/back\slash.mkv`,
		]);
	});

	test("excludes paths outside the root however similar their prefix", async () => {
		const files = await scanSyntheticEntries([
			"/media/library/movie.mkv",
			"/media/library-other/sibling.mkv",
			"/media/other/outside.mkv",
			"/MEDIA/LIBRARY/case-root.mkv",
		]);

		expect(files).toEqual(["/media/library/movie.mkv"]);
	});

	test("admits files under a root written with a trailing separator", async () => {
		const files = await scanSyntheticEntries(
			["/media/library/movie.mkv", "/media/library/sample.mkv", "/media/library/nested/episode.mkv"],
			"/media/library/",
		);

		expect(files).toEqual(["/media/library/movie.mkv", "/media/library/nested/episode.mkv"]);
	});
});

describe("matchesIgnorePattern", () => {
	const root = "/media/library";

	test("name-only patterns match anywhere in the tree", () => {
		expect(matchesIgnorePattern("/media/library/Samples/clip.mkv", root, ["sample*"])).toBe(true);
		expect(matchesIgnorePattern("/media/library/clip.sample.mkv", root, ["*.sample.*"])).toBe(true);
		expect(matchesIgnorePattern("/media/library/movie.mkv", root, ["sample*"])).toBe(false);
	});

	test("path patterns anchor to the scan root", () => {
		expect(matchesIgnorePattern("/media/library/behind the scenes/clip.mkv", root, ["behind the scenes/*"])).toBe(true);
		expect(matchesIgnorePattern("/media/library/movie.mkv", root, ["extras/*"])).toBe(false);
	});

	test("question mark matches a single character", () => {
		expect(matchesIgnorePattern("/media/library/s1e1.mkv", root, ["s?e?.mkv"])).toBe(true);
	});

	test("matches the root case-insensitively", () => {
		expect(matchesIgnorePattern("/MEDIA/LIBRARY/movie.mkv", root, ["movie*"])).toBe(true);
	});

	test("matching is case-insensitive and pattern-less lists disable filtering", () => {
		expect(matchesIgnorePattern("/media/library/TEMP.mkv", root, ["temp*"])).toBe(true);
		expect(matchesIgnorePattern("/media/library/movie.mkv", root, [])).toBe(false);
	});
});
