import { describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Glob } from "bun";

import { SystemResourcesService } from "@/config/system-resources.service";
import { MIB } from "@/utils/bytes/bytes.utils";
import { registerStorageHealthPort, type StorageHealthPort } from "@/utils/storage/storage-health.ports";

import { budgetsFromMemory } from "../../../tests/helpers/budgets.helper";
import {
	createDirectory,
	deleteDirectory,
	deleteTemporaryDirectory,
	directoryExists,
	directoryListingCacheBudget,
	globRelativeScan,
	listDirectoryEntries,
	listDirectoryEntriesCached,
	readDirectoryEntries,
	removeTree,
	scanFiles,
	scanFilesDetailed,
	scanFilesWithStats,
	scanFilesWithStatsDetailed,
	weighDirectoryEntries,
} from "./directory.utils";
import { readFile } from "./file.utils";

const MOVIE_FILE_INDEX_PATTERN = /movie-(\d+)\.mp4$/;

describe("directory entries", () => {
	test("reports each entry's name and type, and an unreadable directory as undefined", async () => {
		const root = await mkdtemp(join(tmpdir(), "reelvault-directory-utils-"));
		try {
			await writeFile(join(root, "file.txt"), "x");
			await createDirectory(join(root, "nested"));

			const entries = await readDirectoryEntries(root);
			expect(entries.toSorted((a, b) => a.name.localeCompare(b.name))).toEqual([
				{ name: "file.txt", isFile: true, isDirectory: false },
				{ name: "nested", isFile: false, isDirectory: true },
			]);
			expect(await listDirectoryEntries(join(root, "missing"))).toBeUndefined();
		} finally {
			await removeTree(root);
		}
	});
});

describe("listDirectoryEntriesCached", () => {
	test("reads a directory once across repeated lookups", async () => {
		const root = await mkdtemp(join(tmpdir(), "reelvault-listing-cache-"));
		const fsPromises = await import("node:fs/promises");
		const readdirSpy = spyOn(fsPromises, "readdir");
		try {
			await writeFile(join(root, "episode.mkv"), "x");

			await listDirectoryEntriesCached(root);
			const second = await listDirectoryEntriesCached(root);

			expect(second).toEqual([{ name: "episode.mkv", isFile: true, isDirectory: false }]);
			expect(readdirSpy.mock.calls.filter(([path]) => path === root)).toHaveLength(1);
		} finally {
			readdirSpy.mockRestore();
			await removeTree(root);
		}
	});
});

describe("globRelativeScan", () => {
	test("gives the separator depth and normalization of a globbed relative path", () => {
		const cases: Array<[string, { depth: number; normalized: boolean }]> = [
			["movie.mkv", { depth: 1, normalized: true }],
			["Season 01/Show.S01E01.mkv", { depth: 2, normalized: true }],
			["a/b/c/movie.mkv", { depth: 4, normalized: true }],
			["..foo/movie.mkv", { depth: 2, normalized: true }],
			[".hidden/movie.mkv", { depth: 2, normalized: true }],
			[".../movie.mkv", { depth: 2, normalized: true }],
			["[tmdbid-1]/movie.mkv", { depth: 2, normalized: true }],
			[String.raw`nested\movie.mkv`, { depth: 1, normalized: true }],
			[String.raw`a\b/c.mkv`, { depth: 2, normalized: true }],
			["", { depth: 1, normalized: false }],
			[".", { depth: 1, normalized: false }],
			["..", { depth: 1, normalized: false }],
			["./movie.mkv", { depth: 2, normalized: false }],
			["nested/./movie.mkv", { depth: 3, normalized: false }],
			["nested/../movie.mkv", { depth: 3, normalized: false }],
			["nested//movie.mkv", { depth: 3, normalized: false }],
			["movie.mkv/", { depth: 2, normalized: false }],
			["/movie.mkv", { depth: 2, normalized: false }],
			[String.raw`..\movie.mkv`, { depth: 1, normalized: false }],
			[String.raw`a/b\../c.mkv`, { depth: 3, normalized: false }],
		];

		for (const [path, expected] of cases) expect(globRelativeScan(path)).toEqual(expected);
	});
});

describe("weighDirectoryEntries", () => {
	test("weighs a listing by each name at twice its length plus 96 bytes per entry", () => {
		const entries = [
			{ name: "ab", isFile: true, isDirectory: false },
			{ name: "abcd", isFile: false, isDirectory: true },
		];

		expect(weighDirectoryEntries(entries)).toBe(204);
	});

	test("weighs four entries at four times one entry with the same name", () => {
		const entry = { name: "movie.mkv", isFile: true, isDirectory: false };

		expect(weighDirectoryEntries([entry])).toBe(114);
		expect(weighDirectoryEntries([entry, entry, entry, entry])).toBe(456);
	});
});

describe("directory listing cache budget", () => {
	test("sizes the directory-listing byte budget from installed RAM", () => {
		expect(budgetsFromMemory(directoryListingCacheBudget, [1, 2, 32])).toEqual([4 * MIB, 8 * MIB, 8 * MIB]);
		expect(directoryListingCacheBudget(new SystemResourcesService({ totalMemoryKiB: () => undefined }))).toBe(4 * MIB);
	});
});

describe("DirUtils", () => {
	test("refuses to delete directories containing video files", async () => {
		const root = await mkdtemp(join(tmpdir(), "reelvault-directory-utils-"));
		const videoPath = join(root, "nested", "movie.mkv");
		await createDirectory(join(root, "nested"));
		await writeFile(videoPath, "video placeholder");

		try {
			expect(await deleteDirectory(root)).toBe(false);
			expect(await readFile(videoPath, "utf8")).toBe("video placeholder");
		} finally {
			await removeTree(root);
		}
	});

	test("deletes temporary directories containing generated video files", async () => {
		const root = await mkdtemp(join(tmpdir(), "reelvault-directory-utils-"));
		const videoPath = join(root, "movie.m4s");
		await writeFile(videoPath, "segment placeholder");

		try {
			expect(await deleteTemporaryDirectory(root)).toBe(true);
			expect(await directoryExists(root)).toBe(false);
		} finally {
			await removeTree(root);
		}
	});

	test("scanFiles returns file paths", async () => {
		const root = await mkdtemp(join(tmpdir(), "reelvault-dir-scan-"));
		const videoPath = join(root, "movie.mp4");
		await writeFile(videoPath, "video sample");

		try {
			const files = await scanFiles(root, ["mp4"]);
			expect(files).toEqual([videoPath]);
		} finally {
			await removeTree(root);
		}
	});

	test("scanFilesWithStats returns file paths with size and mtime", async () => {
		const root = await mkdtemp(join(tmpdir(), "reelvault-dir-stats-"));
		const videoPath = join(root, "movie.mp4");
		await writeFile(videoPath, "video content sample");

		try {
			const entries = await scanFilesWithStats(root, ["mp4"]);
			const { mtimeMs } = await stat(videoPath);
			expect(entries).toEqual([{ filePath: videoPath, size: "video content sample".length, mtimeMs: Math.floor(mtimeMs) }]);
		} finally {
			await removeTree(root);
		}
	});

	test("scanFilesWithStats stops returning entries once the byte cap is reached", async () => {
		const root = await mkdtemp(join(tmpdir(), "reelvault-dir-cap-"));
		for (const name of ["a.mp4", "b.mp4", "c.mp4", "d.mp4", "e.mp4", "f.mp4"]) await writeFile(join(root, name), "x".repeat(100));

		try {
			const entries = await scanFilesWithStats(root, ["mp4"], 10, undefined, { maxBytes: 250 });
			expect(entries).toHaveLength(3);
			expect(entries.map((entry) => entry.size)).toEqual([100, 100, 100]);
		} finally {
			await removeTree(root);
		}
	});

	test("rethrows the abort reason when a scan is cancelled", async () => {
		const root = await mkdtemp(join(tmpdir(), "reelvault-dir-abort-"));
		await writeFile(join(root, "movie.mp4"), "x");
		const controller = new AbortController();
		const reason = new Error("scan cancelled");
		controller.abort(reason);

		try {
			await expect(scanFiles(root, ["mp4"], 10, controller.signal)).rejects.toBe(reason);
		} finally {
			await removeTree(root);
		}
	});

	test("scanFilesWithStats includes a file at depth ten by default", async () => {
		const root = await mkdtemp(join(tmpdir(), "reelvault-dir-depth-"));
		let nested = root;
		for (let i = 0; i < 9; i++) {
			nested = join(nested, `level${i}`);
			await createDirectory(nested);
		}
		const videoPath = join(nested, "movie.mp4");
		await writeFile(videoPath, "x");

		try {
			const entries = await scanFilesWithStats(root, ["mp4"]);
			expect(entries.map((entry) => entry.filePath)).toEqual([videoPath]);
		} finally {
			await removeTree(root);
		}
	});

	test("scanFiles skips dot-prefixed files and directories", async () => {
		const root = await mkdtemp(join(tmpdir(), "reelvault-dir-hidden-"));
		await writeFile(join(root, "movie.mp4"), "visible");
		await writeFile(join(root, ".hidden.mp4"), "hidden file");
		const hiddenDir = join(root, ".hidden-dir");
		await createDirectory(hiddenDir);
		await writeFile(join(hiddenDir, "nested.mp4"), "hidden dir");

		try {
			const files = await scanFiles(root, ["mp4"]);
			expect(files).toEqual([join(root, "movie.mp4")]);
		} finally {
			await removeTree(root);
		}
	});
});

describe("detailed scan completeness", () => {
	test("scanFilesWithStatsDetailed reports a complete listing for a readable root", async () => {
		const root = await mkdtemp(join(tmpdir(), "reelvault-dir-detailed-"));
		const videoPath = join(root, "movie.mp4");
		await writeFile(videoPath, "video content sample");

		try {
			const outcome = await scanFilesWithStatsDetailed(root, ["mp4"]);
			const { mtimeMs } = await stat(videoPath);

			expect(outcome.incomplete).toBe(false);
			expect(outcome.walkFailed).toBe(false);
			expect(outcome.entries).toEqual([{ filePath: videoPath, size: "video content sample".length, mtimeMs: Math.floor(mtimeMs) }]);
		} finally {
			await removeTree(root);
		}
	});

	test("scanFilesDetailed reports a failed walk as incomplete while scanFiles still returns empty", async () => {
		const root = await mkdtemp(join(tmpdir(), "reelvault-dir-walkfail-"));
		const missingRoot = join(root, "missing");

		try {
			expect(await scanFilesDetailed(missingRoot, ["mp4"])).toEqual({ entries: [], incomplete: true, walkFailed: true });
			expect(await scanFiles(missingRoot, ["mp4"])).toEqual([]);
		} finally {
			await removeTree(root);
		}
	});
});

describe("scanFiles name matching", () => {
	test("scanFiles excludes a file deeper than the default depth", async () => {
		const root = await mkdtemp(join(tmpdir(), "reelvault-dir-depth-over-"));
		let nested = root;
		for (let i = 0; i < 10; i++) {
			nested = join(nested, `level${i}`);
			await createDirectory(nested);
		}
		await writeFile(join(nested, "movie.mp4"), "x");

		try {
			expect(await scanFiles(root, ["mp4"])).toEqual([]);
		} finally {
			await removeTree(root);
		}
	});

	test("scanFiles returns joined paths for a root with a trailing separator", async () => {
		const root = await mkdtemp(join(tmpdir(), "reelvault-dir-trailing-"));
		const videoPath = join(root, "movie.mp4");
		await writeFile(videoPath, "x");

		try {
			expect(await scanFiles(`${root}/`, ["mp4"])).toEqual([videoPath]);
			expect(await scanFiles(`${root}//`, ["mp4"])).toEqual([videoPath]);
		} finally {
			await removeTree(root);
		}
	});

	test("scanFiles finds files whose extensions differ only by letter case", async () => {
		const root = await mkdtemp(join(tmpdir(), "reelvault-dir-case-"));
		await writeFile(join(root, "MOVIE.MP4"), "upper");
		await writeFile(join(root, "Movie.MkV"), "mixed");
		await writeFile(join(root, "notes.txt"), "not media");

		try {
			const files = await scanFiles(root, ["mp4", "mkv"]);
			expect(files.toSorted()).toEqual([join(root, "MOVIE.MP4"), join(root, "Movie.MkV")]);
		} finally {
			await removeTree(root);
		}
	});

	test("scanFiles keeps a caller-supplied glob extension pattern intact", async () => {
		const root = await mkdtemp(join(tmpdir(), "reelvault-dir-pattern-"));
		await writeFile(join(root, "broken.MkV"), "mixed");
		await writeFile(join(root, "notes.txt"), "not media");

		try {
			const files = await scanFiles(root, ["[mM][kK][vV]"]);
			expect(files).toEqual([join(root, "broken.MkV")]);
		} finally {
			await removeTree(root);
		}
	});

	test("scanFiles finds names beginning with two dots and still skips hidden names", async () => {
		const root = await mkdtemp(join(tmpdir(), "reelvault-dir-dotdot-"));
		await writeFile(join(root, ".._.._traversal-name.mp4"), "dotdot name");
		await writeFile(join(root, "movie.mp4"), "visible");
		await writeFile(join(root, ".hidden.mp4"), "hidden file");
		const nested = join(root, "sub");
		await createDirectory(nested);
		await writeFile(join(nested, "..foo.mp4"), "nested dotdot name");

		try {
			const files = await scanFiles(root, ["mp4"]);
			expect(files.toSorted()).toEqual([join(root, ".._.._traversal-name.mp4"), join(root, "movie.mp4"), join(nested, "..foo.mp4")]);
		} finally {
			await removeTree(root);
		}
	});

	test("scanFiles admits two-dot names after every primary match", async () => {
		const root = await mkdtemp(join(tmpdir(), "reelvault-dir-dotdot-order-"));
		const nested = join(root, "sub");
		await createDirectory(nested);
		await writeFile(join(root, "movie.mp4"), "visible");
		await writeFile(join(nested, "movie2.mp4"), "nested visible");
		await writeFile(join(root, "..root.mp4"), "root dotdot name");
		await writeFile(join(root, "...triple.mp4"), "three-dot name");
		await writeFile(join(nested, "..nested.mp4"), "nested dotdot name");

		try {
			const files = await scanFiles(root, ["mp4"]);
			expect(files.slice(0, 2).toSorted()).toEqual([join(root, "movie.mp4"), join(nested, "movie2.mp4")]);
			expect(files.slice(2).toSorted()).toEqual([join(root, "...triple.mp4"), join(root, "..root.mp4"), join(nested, "..nested.mp4")]);
		} finally {
			await removeTree(root);
		}
	});

	test("scanFiles skips two-dot names inside hidden directories", async () => {
		const root = await mkdtemp(join(tmpdir(), "reelvault-dir-dotdot-hidden-"));
		const nested = join(root, "sub");
		const hiddenDir = join(root, ".hidden-dir");
		await createDirectory(nested);
		await createDirectory(hiddenDir);
		await writeFile(join(root, "movie.mp4"), "visible");
		await writeFile(join(root, "..visible.mp4"), "root dotdot name");
		await writeFile(join(nested, "..nested.mp4"), "nested dotdot name");
		await writeFile(join(hiddenDir, "..foo.mp4"), "hidden dotdot name");
		await writeFile(join(hiddenDir, "movie.mp4"), "hidden dir movie");

		try {
			const files = await scanFiles(root, ["mp4"]);
			expect(files.toSorted()).toEqual([join(root, "..visible.mp4"), join(root, "movie.mp4"), join(nested, "..nested.mp4")]);
		} finally {
			await removeTree(root);
		}
	});
});

describe("scanFiles through links", () => {
	test("scanFiles finds a linked file whose target stays inside the root", async () => {
		const root = await mkdtemp(join(tmpdir(), "reelvault-dir-link-file-"));
		// The target sits in a dot-prefixed directory the glob cannot reach
		// directly, so the link is the only way the scan can find the file.
		const storage = join(root, ".storage");
		await createDirectory(storage);
		await writeFile(join(storage, "movie.mp4"), "video");
		await symlink(join(storage, "movie.mp4"), join(root, "linked.mp4"));

		try {
			const files = await scanFiles(root, ["mp4"]);
			expect(files).toEqual([join(root, "linked.mp4")]);
		} finally {
			await removeTree(root);
		}
	});

	test("scanFiles finds files under a linked directory", async () => {
		const root = await mkdtemp(join(tmpdir(), "reelvault-dir-link-dir-"));
		// The pool directory is dot-prefixed, so the glob cannot reach the file
		// directly — only through the visible link can.
		const pool = join(root, ".pool");
		await createDirectory(pool);
		await writeFile(join(pool, "movie.mp4"), "video");
		await symlink(pool, join(root, "dirlink"));

		try {
			const files = await scanFiles(root, ["mp4"]);
			expect(files).toEqual([join(root, "dirlink", "movie.mp4")]);
		} finally {
			await removeTree(root);
		}
	});

	test("scanFiles skips links whose targets lie outside the root", async () => {
		const root = await mkdtemp(join(tmpdir(), "reelvault-dir-link-escape-"));
		const outside = await mkdtemp(join(tmpdir(), "reelvault-outside-"));
		await writeFile(join(root, "movie.mp4"), "visible");
		await writeFile(join(outside, "escaped.mp4"), "outside");
		await symlink(join(outside, "escaped.mp4"), join(root, "extfile.mp4"));
		await symlink(outside, join(root, "extdir"));

		try {
			const files = await scanFiles(root, ["mp4"]);
			expect(files).toEqual([join(root, "movie.mp4")]);
		} finally {
			await Promise.all([removeTree(root), removeTree(outside)]);
		}
	});

	test("scanFiles skips a broken link and returns the remaining files", async () => {
		const root = await mkdtemp(join(tmpdir(), "reelvault-dir-link-broken-"));
		await writeFile(join(root, "movie.mp4"), "visible");
		await symlink(join(root, "gone.mp4"), join(root, "broken.mp4"));

		try {
			const files = await scanFiles(root, ["mp4"]);
			expect(files).toEqual([join(root, "movie.mp4")]);
		} finally {
			await removeTree(root);
		}
	});

	test("scanFiles yields a file reachable directly and through a link only once", async () => {
		const root = await mkdtemp(join(tmpdir(), "reelvault-dir-link-dedupe-"));
		await writeFile(join(root, "movie.mp4"), "video");
		await symlink(join(root, "movie.mp4"), join(root, "link.mp4"));

		try {
			const files = await scanFiles(root, ["mp4"]);
			expect(files).toHaveLength(1);
			const [found] = files;
			if (!found) throw new Error("Expected one scanned file");

			expect([join(root, "link.mp4"), join(root, "movie.mp4")]).toContain(found);
		} finally {
			await removeTree(root);
		}
	});

	test("scanFiles returns each file once when the root contains a cyclic link", async () => {
		const root = await mkdtemp(join(tmpdir(), "reelvault-dir-link-cycle-"));
		await writeFile(join(root, "movie.mp4"), "video");
		await symlink(".", join(root, "loop"));
		await symlink("self.mp4", join(root, "self.mp4"));

		try {
			// The abort bounds the scan if the glob walk ever follows the cycle
			// instead of ending: a hang then fails this test instead of the suite.
			const files = await scanFiles(root, ["mp4"], 10, AbortSignal.timeout(2_000));
			expect(files).toEqual([join(root, "movie.mp4")]);
		} finally {
			await removeTree(root);
		}
	});
});

describe("scanFiles confinement admission", () => {
	test("resolves the scan root once for a whole scan", async () => {
		const root = await mkdtemp(join(tmpdir(), "reelvault-dir-root-count-"));
		const nested = join(root, "sub");
		await createDirectory(nested);
		await Promise.all([
			writeFile(join(root, "a.mp4"), "a"),
			writeFile(join(root, "b.mp4"), "b"),
			writeFile(join(nested, "c.mp4"), "c"),
			writeFile(join(nested, "d.mp4"), "d"),
		]);

		const fsPromises = await import("node:fs/promises");
		const realpathSpy = spyOn(fsPromises, "realpath");
		try {
			const files = await scanFiles(root, ["mp4"]);

			expect(files.toSorted()).toEqual([join(root, "a.mp4"), join(root, "b.mp4"), join(nested, "c.mp4"), join(nested, "d.mp4")]);
			expect(realpathSpy.mock.calls.filter(([path]) => path === root)).toHaveLength(1);
		} finally {
			realpathSpy.mockRestore();
			await removeTree(root);
		}
	});

	test("keeps glob order when later files finish confinement first", async () => {
		const root = await mkdtemp(join(tmpdir(), "reelvault-dir-order-"));
		const fileCount = 24;
		try {
			await Promise.all(
				Array.from({ length: fileCount }, (_, index) => writeFile(join(root, `movie-${String(index).padStart(2, "0")}.mp4`), "video")),
			);
			const globbed = await Array.fromAsync(new Glob("**/*.mp4").scan({ cwd: root, onlyFiles: true, dot: false, followSymlinks: true }));
			const expected = globbed.map((file) => join(root, file));

			const fsPromises = await import("node:fs/promises");
			// A single-signature view of the overloaded realpath so the spy can
			// delay it: mockImplementation must accept the full overload set of
			// the fs/promises binding, whose buffer-returning overload this
			// delaying wrapper does not implement. The scan only ever calls
			// realpath with a string path and reads a string back.
			const fsWithStringRealpath: { realpath: (path: string) => Promise<string> } = fsPromises;
			const originalRealpath = fsWithStringRealpath.realpath;
			const realpathSpy = spyOn(fsWithStringRealpath, "realpath").mockImplementation(async (path) => {
				const match = MOVIE_FILE_INDEX_PATTERN.exec(path);
				if (match?.[1]) await Bun.sleep((fileCount - Number(match[1])) * 2);

				return await originalRealpath(path);
			});
			try {
				expect(await scanFiles(root, ["mp4"])).toEqual(expected);
			} finally {
				realpathSpy.mockRestore();
			}
		} finally {
			await removeTree(root);
		}
	});
});

describe("createDirectory deadline", () => {
	test("returns false instead of hanging when creating the directory never settles", async () => {
		const root = await mkdtemp(join(tmpdir(), "reelvault-directory-mkdir-deadline-"));
		const hangingPath = join(root, "hanging", "nested");
		const fsPromises = await import("node:fs/promises");
		// A single-signature view of the overloaded mkdir so the spy can hang one
		// path: the helper only ever calls it with a string path and recursive.
		const fsWithMkdir: { mkdir: (path: string, options?: { recursive?: boolean }) => Promise<string | undefined> } = fsPromises;
		const originalMkdir = fsWithMkdir.mkdir;
		const mkdirSpy = spyOn(fsWithMkdir, "mkdir").mockImplementation((path, options) => {
			if (path === hangingPath) {
				return new Promise<undefined>(() => {
					// Never settles: the deadline must cut the creation off.
				});
			}

			return originalMkdir(path, options);
		});
		try {
			expect(await createDirectory(hangingPath, 20)).toBe(false);
			expect(await createDirectory(join(root, "made"), 20)).toBe(true);
			expect(await directoryExists(join(root, "made"))).toBe(true);
		} finally {
			mkdirSpy.mockRestore();
			await removeTree(root);
		}
	});
});

describe("directory reads on a degraded root", () => {
	const root = "/mnt/bad";
	const degraded: StorageHealthPort = {
		getRootForPath: () => root,
		isRootDegraded: () => true,
		recordFailure: () => undefined,
		recordSuccess: () => undefined,
	};

	test("raises storage.unavailable instead of returning an empty listing", async () => {
		registerStorageHealthPort(degraded);
		try {
			await expect(readDirectoryEntries(join(root, "Season 1"))).rejects.toMatchObject({
				category: "internal",
				code: "storage.unavailable",
			});
		} finally {
			registerStorageHealthPort(undefined);
		}
	});
});
