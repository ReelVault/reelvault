import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { removeTree } from "@/utils/filesystem/directory.utils";
import { CatalogTreeWalker, findDocumentsByNames, findMatchingFiles } from "./catalog-tree.walker";

describe("CatalogTreeWalker", () => {
	test("collects every file and subdirectory grouped by parent path", async () => {
		const root = await mkdtemp(join(tmpdir(), "reelvault-walker-"));
		await mkdir(join(root, "a"), { recursive: true });
		await mkdir(join(root, "b", "c"), { recursive: true });
		await Promise.all([
			writeFile(join(root, "root.nfo"), "x"),
			writeFile(join(root, "a", "file.mkv"), "x"),
			writeFile(join(root, "b", "c", "deep.mkv"), "x"),
		]);

		try {
			const tree = await new CatalogTreeWalker({ listEntries: defaultListEntries, getIoConcurrency: () => 4 }).collect(root);
			const rootNode = tree.get(root);
			expect(rootNode?.files).toEqual([join(root, "root.nfo")]);
			expect(rootNode?.subdirectories.toSorted()).toEqual([join(root, "a"), join(root, "b")]);
			expect(tree.get(join(root, "b", "c"))?.files).toEqual([join(root, "b", "c", "deep.mkv")]);
			expect(tree.get(join(root, "a"))?.subdirectories).toEqual([]);
		} finally {
			await removeTree(root);
		}
	});

	test("treats an unreadable directory as empty", async () => {
		const tree = await new CatalogTreeWalker({
			listEntries: (directory) =>
				directory === "/media/broken"
					? Promise.reject(new Error("EACCES"))
					: Promise.resolve([
							{ name: "broken", isFile: false, isDirectory: true },
							{ name: "file.mkv", isFile: true, isDirectory: false },
						]),
			getIoConcurrency: () => 2,
		}).collect("/media");

		expect(tree.get("/media")?.files).toEqual(["/media/file.mkv"]);
		expect(tree.get("/media/broken")).toEqual({ files: [], subdirectories: [] });
	});
});

describe("findMatchingFiles", () => {
	const tree = new Map<string, { files: string[]; subdirectories: string[] }>([
		["/lib", { files: ["/lib/root.mkv"], subdirectories: ["/lib/show"] }],
		["/lib/show", { files: ["/lib/show/s01e01.mkv"], subdirectories: ["/lib/show/season"] }],
		["/lib/show/season", { files: ["/lib/show/season/s01e02.mkv"], subdirectories: [] }],
	]);

	test("matches recursively by default", () => {
		const matched = findMatchingFiles(tree, "/lib", (path) => path.endsWith(".mkv"));

		expect(matched).toEqual(["/lib/root.mkv", "/lib/show/s01e01.mkv", "/lib/show/season/s01e02.mkv"]);
	});

	test("recursive:false only matches files directly inside the directory", () => {
		const matched = findMatchingFiles(tree, "/lib/show", (path) => path.endsWith(".mkv"), { recursive: false });

		expect(matched).toEqual(["/lib/show/s01e01.mkv"]);
	});

	test("an unknown directory matches nothing", () => {
		expect(findMatchingFiles(tree, "/missing", () => true)).toEqual([]);
	});
});

describe("findDocumentsByNames", () => {
	const tree = new Map<string, { files: string[]; subdirectories: string[] }>([
		["/lib", { files: ["/lib/Movie.NFO", "/lib/tvshow.nfo"], subdirectories: ["/lib/show"] }],
		["/lib/show", { files: ["/lib/show/movie.reelvault.nfo"], subdirectories: [] }],
	]);

	test("matches sidecar names case-insensitively and recursively", () => {
		expect(findDocumentsByNames(tree, "/lib", ["movie.nfo", "movie.reelvault.nfo"])).toEqual([
			"/lib/Movie.NFO",
			"/lib/show/movie.reelvault.nfo",
		]);
	});

	test("keeps one document per directory, preferring the standard name", () => {
		const bothDialects = new Map<string, { files: string[]; subdirectories: string[] }>([
			["/lib", { files: ["/lib/movie.reelvault.nfo", "/lib/movie.nfo"], subdirectories: ["/lib/show"] }],
			["/lib/show", { files: ["/lib/show/tvshow.reelvault.nfo", "/lib/show/tvshow.nfo"], subdirectories: [] }],
		]);

		expect(findDocumentsByNames(bothDialects, "/lib", ["movie.nfo", "movie.reelvault.nfo"])).toEqual(["/lib/movie.nfo"]);
		expect(findDocumentsByNames(bothDialects, "/lib", ["tvshow.nfo", "tvshow.reelvault.nfo"])).toEqual(["/lib/show/tvshow.nfo"]);
	});

	test("ignores hidden, temporary and sample documents relative to the root", () => {
		const ignored = new Map<string, { files: string[]; subdirectories: string[] }>([
			["/lib", { files: ["/lib/movie.nfo", "/lib/sample.nfo"], subdirectories: [] }],
			["/lib/.recycle", { files: ["/lib/.recycle/movie.nfo"], subdirectories: [] }],
			["/lib/backup~", { files: ["/lib/backup~/movie.nfo"], subdirectories: [] }],
		]);

		expect(findDocumentsByNames(ignored, "/lib", ["movie.nfo", "movie.reelvault.nfo"])).toEqual(["/lib/movie.nfo"]);
	});
});

async function defaultListEntries(directory: string) {
	const entries = await readdir(directory, { withFileTypes: true });

	return entries.map((entry) => ({ name: entry.name, isFile: entry.isFile(), isDirectory: entry.isDirectory() }));
}
