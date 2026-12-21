import { describe, expect, test } from "bun:test";

import { buildOwnershipIndex, isOwnedSidecar } from "./orphan-sidecars.detector";
import type { OrphanSidecarType } from "./orphan-sidecars.types";

type OwnershipIndex = ReturnType<typeof buildOwnershipIndex>;

function owned(index: OwnershipIndex, path: string, type: OrphanSidecarType): boolean {
	return isOwnedSidecar(path, type, index);
}

describe("orphan sidecar ownership index", () => {
	test("episodes in one folder share the folder documents and artwork", () => {
		const index = buildOwnershipIndex(
			[{ filePath: "/media/tv/Show/Season 01/Episode One.mkv" }, { filePath: "/media/tv/Show/Season 01/Episode Two.mkv" }],
			[],
		);

		expect(owned(index, "/media/tv/Show/Season 01/movie.nfo", "nfo")).toBe(true);
		expect(owned(index, "/media/tv/Show/Season 01/tvshow.reelvault.nfo.bak", "nfo")).toBe(true);
		expect(owned(index, "/media/tv/Show/Season 01/season.nfo", "nfo")).toBe(true);
		expect(owned(index, "/media/tv/Show/Season 01/poster.jpg", "artwork")).toBe(true);
		expect(owned(index, "/media/tv/Show/Season 01/fanart.jpg", "artwork")).toBe(true);
		expect(owned(index, "/media/tv/Show/Season 01/Episode One.nfo", "nfo")).toBe(true);
		expect(owned(index, "/media/tv/Show/Season 01/Episode Two-thumb.jpg", "artwork")).toBe(true);
		expect(owned(index, "/media/tv/Show/Season 01/unknown.nfo", "nfo")).toBe(false);
	});

	test("folder documents reach three ancestor levels and stop there", () => {
		const index = buildOwnershipIndex([{ filePath: "/a/b/c/d/e/deep.mkv" }], []);

		expect(owned(index, "/a/b/c/d/e/movie.nfo", "nfo")).toBe(true);
		expect(owned(index, "/a/b/c/d/movie.nfo.bak", "nfo")).toBe(true);
		expect(owned(index, "/a/b/c/poster.jpg", "artwork")).toBe(true);
		expect(owned(index, "/a/b/tvshow.nfo", "nfo")).toBe(true);
		expect(owned(index, "/a/movie.nfo", "nfo")).toBe(false);
		expect(owned(index, "/movie.nfo", "nfo")).toBe(false);
	});

	test("a shallow file gains ancestors beyond a deeper file's three levels", () => {
		const index = buildOwnershipIndex([{ filePath: "/a/b/c/d/e/deep.mkv" }, { filePath: "/a/b/shallow.mkv" }], []);

		expect(owned(index, "/a/movie.nfo", "nfo")).toBe(true);
		expect(owned(index, "/a/poster.jpg", "artwork")).toBe(true);
		expect(owned(index, "/movie.nfo.bak", "nfo")).toBe(true);
	});

	test("a file at the filesystem root owns the root folder documents", () => {
		const index = buildOwnershipIndex([{ filePath: "/RootFile.mkv" }], []);

		expect(owned(index, "/movie.nfo", "nfo")).toBe(true);
		expect(owned(index, "/movie.nfo.bak", "nfo")).toBe(true);
		expect(owned(index, "/poster.jpg", "artwork")).toBe(true);
		expect(owned(index, "/RootFile.nfo", "nfo")).toBe(true);
		expect(index.derivedPaths.has("/rootfile.nfo")).toBe(true);
		expect(index.derivedPaths.has("/movie.reelvault.nfo.bak")).toBe(true);
	});

	test("duplicate media rows derive each key only once", () => {
		const index = buildOwnershipIndex([{ filePath: "/lib/Film.mkv" }, { filePath: "/lib/Film.mkv" }], []);

		// 5 episode keys (`Film` and `film` collapse) + 15 folder keys for `/lib` + 15 for `/`.
		expect(index.derivedPaths.size).toBe(35);
		expect(index.derivedPaths.has("/lib/film.nfo")).toBe(true);
		expect(index.derivedPaths.has("/lib/film.nfo.bak")).toBe(true);
		expect(index.derivedPaths.has("/lib/film.reelvault.nfo.bak")).toBe(true);
		expect(index.derivedPaths.has("/lib/film-thumb.jpg")).toBe(true);
		expect(index.derivedPaths.has("/lib/tvshow.nfo")).toBe(true);
		expect(index.derivedPaths.has("/lib/landscape.jpg")).toBe(true);
		expect(index.derivedPaths.has("/folder.jpg")).toBe(true);
	});

	test("case-mixed episode and folder names derive lower-cased season keys", () => {
		const index = buildOwnershipIndex([{ filePath: "/Media/TV/Show/Season 01/UPPER EP.mkv" }], []);

		expect(index.derivedPaths.has("/media/tv/show/season 01/upper ep.nfo.bak")).toBe(true);
		expect(index.derivedPaths.has("/media/tv/show/season 01/season01.nfo")).toBe(true);
		expect(index.derivedPaths.has("/media/tv/show/season 01/season01-reelvault.nfo.bak")).toBe(true);
		expect(index.derivedPaths.has("/media/tv/show/season 01/season01-poster.jpg")).toBe(true);
		expect(owned(index, "/MEDIA/TV/SHOW/SEASON 01/MOVIE.NFO", "nfo")).toBe(true);
		expect(owned(index, "/media/tv/show/season 02/season01.nfo", "nfo")).toBe(false);
	});

	test("backup variants of documents are owned while artwork backups are not", () => {
		const index = buildOwnershipIndex([{ filePath: "/lib/Film.mkv" }], []);

		expect(owned(index, "/lib/Film.nfo.bak", "nfo")).toBe(true);
		expect(owned(index, "/lib/movie.reelvault.nfo.bak", "nfo")).toBe(true);
		expect(owned(index, "/lib/poster.jpg", "artwork")).toBe(true);
		expect(owned(index, "/lib/poster.jpg.bak", "artwork")).toBe(false);
		expect(owned(index, "/lib/Film-thumb.jpg.bak", "artwork")).toBe(false);
	});

	test("a subtitle row and a language subtitle beside a known episode are owned", () => {
		const index = buildOwnershipIndex([{ filePath: "/lib/Film (2020).mkv" }], ["/lib/Film (2020).en.srt"]);

		expect(owned(index, "/lib/Film (2020).en.srt", "subtitle")).toBe(true);
		expect(owned(index, "/lib/Film (2020).fr.srt", "subtitle")).toBe(true);
		expect(owned(index, "/lib/Other Film.fr.srt", "subtitle")).toBe(false);
		expect(index.subtitlePaths.has("/lib/film (2020).en.srt")).toBe(true);
	});
});
