import { describe, expect, spyOn, test } from "bun:test";
import { mkdtemp, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createDirectory,
	deleteDirectory,
	deleteTemporaryDirectory,
	directoryExists,
	listDirectoryEntries,
	listDirectoryEntriesCached,
	readDirectoryEntries,
	removeTree,
	scanFiles,
	scanFilesWithStats,
} from "@/utils/directory.utils";
import { readFile } from "@/utils/file.utils";
import { registerStorageHealthPort, type StorageHealthPort } from "@/utils/storage-health.ports";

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
