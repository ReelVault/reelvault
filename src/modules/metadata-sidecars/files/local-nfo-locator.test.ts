import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { listDirectoryEntriesCached } from "@/utils/filesystem/directory.utils";

import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../tests/helpers/module-mock.helper";
import { useTempDir } from "../../../../tests/helpers/temp-dir.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { buildDirectoryNames, invalidateLocalNfoDirectoryCache, locateLocalNfoChain, weighDirectoryNames } from "./local-nfo.locator";

const realListDirectoryEntriesCached = listDirectoryEntriesCached;
let listingUnavailable = false;

mockModuleWithRealExports("@/utils/filesystem/directory.utils", {
	listDirectoryEntriesCached: (directory: string) =>
		listingUnavailable ? Promise.resolve(undefined) : realListDirectoryEntriesCached(directory),
});

afterAll(() => {
	restoreModuleMocks();
});

// The locator resolves path policies from the database; give it a migrated DB.
useTestDatabase();
const tempDir = useTempDir("reelvault-nfo-locator-");
let root: string;
let movieDir: string;
let seriesDir: string;
let seasonDir: string;

beforeEach(() => {
	listingUnavailable = false;
	root = tempDir();
	movieDir = join(root, "Backrooms (2026)");
	seriesDir = join(root, "Alien Earth (2025)");
	seasonDir = join(seriesDir, "Season 01");
	mkdirSync(movieDir, { recursive: true });
	mkdirSync(seasonDir, { recursive: true });
	writeFileSync(join(movieDir, "backrooms.2026.mkv"), "x");
	writeFileSync(join(movieDir, "movie.nfo"), "x");
	writeFileSync(join(seriesDir, "tvshow.nfo"), "x");
	writeFileSync(join(seasonDir, "season01.nfo"), "x");
	writeFileSync(join(seasonDir, "E01.nfo"), "x");
	writeFileSync(join(seasonDir, "E01.mkv"), "x");
	invalidateLocalNfoDirectoryCache();
});

describe("locateLocalNfoChain", () => {
	test("finds basename.nfo before movie.nfo next to a film", async () => {
		const dir = join(root, "Basename Film (2026)");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "basename.2026.mkv"), "x");
		writeFileSync(join(dir, "basename.2026.nfo"), "x");
		writeFileSync(join(dir, "movie.nfo"), "x");

		const chain = await locateLocalNfoChain(join(dir, "basename.2026.mkv"), "movie");

		expect(chain.movieDocument).toBe(join(dir, "basename.2026.nfo"));
	});

	test("prefers basename.nfo over movie.nfo and both snapshots when every candidate is present", async () => {
		const dir = join(root, "Every Candidate (2026)");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "every.candidate.mkv"), "x");
		writeFileSync(join(dir, "every.candidate.nfo"), "x");
		writeFileSync(join(dir, "movie.nfo"), "x");
		writeFileSync(join(dir, "every.candidate.reelvault.nfo"), "x");
		writeFileSync(join(dir, "movie.reelvault.nfo"), "x");

		const chain = await locateLocalNfoChain(join(dir, "every.candidate.mkv"), "movie");

		expect(chain.movieDocument).toBe(join(dir, "every.candidate.nfo"));
	});

	test("falls back to movie.nfo", async () => {
		const chain = await locateLocalNfoChain(join(movieDir, "backrooms.2026.mkv"), "movie");

		expect(chain.movieDocument).toBe(join(movieDir, "movie.nfo"));
	});

	test("walks the episode chain: sibling, season and series documents", async () => {
		const chain = await locateLocalNfoChain(join(seasonDir, "E01.mkv"), "tv_show");

		expect(chain.episodeDocument).toBe(join(seasonDir, "E01.nfo"));
		expect(chain.seasonDocument).toBe(join(seasonDir, "season01.nfo"));
		expect(chain.seriesDocument).toBe(join(seriesDir, "tvshow.nfo"));
	});

	test("accepts the unpadded season.nfo next to the episodes", async () => {
		const seasonTwoDir = join(seriesDir, "Season 02");
		mkdirSync(seasonTwoDir, { recursive: true });
		writeFileSync(join(seasonTwoDir, "season.nfo"), "x");
		writeFileSync(join(seasonTwoDir, "E01.mkv"), "x");

		const chain = await locateLocalNfoChain(join(seasonTwoDir, "E01.mkv"), "tv_show");

		expect(chain.seasonDocument).toBe(join(seasonTwoDir, "season.nfo"));
		expect(chain.seriesDocument).toBe(join(seriesDir, "tvshow.nfo"));
	});

	test("finds no movie document when the folder holds no sidecars", async () => {
		const chain = await locateLocalNfoChain(join(root, "nothing.mkv"), "movie");

		expect(chain.movieDocument).toBeUndefined();
	});

	test("falls back to the app's own .reelvault.nfo snapshot for a film", async () => {
		const dir = join(root, "Own Format (2026)");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "own.format.mkv"), "x");
		writeFileSync(join(dir, "movie.reelvault.nfo"), "x");

		expect((await locateLocalNfoChain(join(dir, "own.format.mkv"), "movie")).movieDocument).toBe(join(dir, "movie.reelvault.nfo"));

		// A standard .nfo still wins over the app's snapshot.
		writeFileSync(join(dir, "movie.nfo"), "x");
		invalidateLocalNfoDirectoryCache(dir);
		expect((await locateLocalNfoChain(join(dir, "own.format.mkv"), "movie")).movieDocument).toBe(join(dir, "movie.nfo"));
	});

	test("reads reelvault series, season and episode snapshots", async () => {
		const series = join(root, "Own Series (2025)");
		const season = join(series, "Season 01");
		mkdirSync(season, { recursive: true });
		writeFileSync(join(season, "E01.mkv"), "x");
		writeFileSync(join(season, "E01.reelvault.nfo"), "x");
		writeFileSync(join(season, "season01-reelvault.nfo"), "x");
		writeFileSync(join(series, "tvshow.reelvault.nfo"), "x");

		const chain = await locateLocalNfoChain(join(season, "E01.mkv"), "tv_show");

		expect(chain.episodeDocument).toBe(join(season, "E01.reelvault.nfo"));
		expect(chain.seasonDocument).toBe(join(season, "season01-reelvault.nfo"));
		expect(chain.seriesDocument).toBe(join(series, "tvshow.reelvault.nfo"));
	});

	test("finds the only present document among all thirteen episode candidates", async () => {
		const series = join(root, "Thirteen Candidates (2025)");
		const season = join(series, "Season 01");
		mkdirSync(season, { recursive: true });
		writeFileSync(join(season, "E01.mkv"), "x");
		writeFileSync(join(series, "tvshow.reelvault.nfo"), "x");

		const chain = await locateLocalNfoChain(join(season, "E01.mkv"), "tv_show");

		expect(chain.episodeDocument).toBeUndefined();
		expect(chain.seasonDocument).toBeUndefined();
		expect(chain.seriesDocument).toBe(join(series, "tvshow.reelvault.nfo"));
	});
});

describe("locateLocalNfoChain name matching and caching", () => {
	test("matches a mixed-case NFO only when names are case-insensitive", async () => {
		const dir = join(root, "Case Film (2026)");
		mkdirSync(dir, { recursive: true });
		const video = join(dir, "case.film.mkv");
		writeFileSync(video, "x");
		writeFileSync(join(dir, "CASE.FILM.NFO"), "x");

		expect((await locateLocalNfoChain(video, "movie", { caseInsensitive: true })).movieDocument).toBe(join(dir, "CASE.FILM.NFO"));
		expect((await locateLocalNfoChain(video, "movie", { caseInsensitive: false })).movieDocument).toBeUndefined();
	});

	test("returns the real on-disk name for a case-insensitive movie document", async () => {
		const dir = join(root, "Upper Film (2026)");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "upper.mkv"), "x");
		writeFileSync(join(dir, "MOVIE.NFO"), "x");

		expect((await locateLocalNfoChain(join(dir, "upper.mkv"), "movie", { caseInsensitive: true })).movieDocument).toBe(
			join(dir, "MOVIE.NFO"),
		);
		expect((await locateLocalNfoChain(join(dir, "upper.mkv"), "movie", { caseInsensitive: false })).movieDocument).toBeUndefined();
	});

	test("returns the real on-disk names for case-insensitive episode and series documents", async () => {
		const series = join(root, "Upper Show (2025)");
		const season = join(series, "Season 01");
		mkdirSync(season, { recursive: true });
		writeFileSync(join(season, "SHOW.mkv"), "x");
		writeFileSync(join(season, "SHOW.NFO"), "x");
		writeFileSync(join(series, "TVSHOW.NFO"), "x");

		const chain = await locateLocalNfoChain(join(season, "SHOW.mkv"), "tv_show", { caseInsensitive: true });

		expect(chain.episodeDocument).toBe(join(season, "SHOW.NFO"));
		expect(chain.seriesDocument).toBe(join(series, "TVSHOW.NFO"));

		const strict = await locateLocalNfoChain(join(season, "SHOW.mkv"), "tv_show", { caseInsensitive: false });

		expect(strict.episodeDocument).toBeUndefined();
		expect(strict.seriesDocument).toBeUndefined();
	});

	test("resolves a mixed-case NFO after exact-only lookups on the same directory", async () => {
		const dir = join(root, "Lazy Fold Film (2026)");
		mkdirSync(dir, { recursive: true });
		const video = join(dir, "lazy.fold.mkv");
		writeFileSync(video, "x");
		writeFileSync(join(dir, "LAZY.FOLD.NFO"), "x");

		expect((await locateLocalNfoChain(video, "movie", { caseInsensitive: false })).movieDocument).toBeUndefined();
		expect((await locateLocalNfoChain(video, "movie", { caseInsensitive: true })).movieDocument).toBe(join(dir, "LAZY.FOLD.NFO"));
		expect((await locateLocalNfoChain(video, "movie", { caseInsensitive: false })).movieDocument).toBeUndefined();
	});

	test("retries a directory whose listing failed instead of caching it as empty", async () => {
		const dir = join(root, "Late Directory (2026)");
		const video = join(dir, "late.mkv");

		expect((await locateLocalNfoChain(video, "movie")).movieDocument).toBeUndefined();

		mkdirSync(dir, { recursive: true });
		writeFileSync(video, "x");
		writeFileSync(join(dir, "movie.nfo"), "x");

		expect((await locateLocalNfoChain(video, "movie")).movieDocument).toBe(join(dir, "movie.nfo"));
	});

	test("finds movie.nfo through per-candidate exists checks when the listing is unavailable", async () => {
		const dir = join(root, "Unlisted Movie (2026)");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "unlisted.mkv"), "x");
		writeFileSync(join(dir, "movie.nfo"), "x");
		listingUnavailable = true;

		expect((await locateLocalNfoChain(join(dir, "unlisted.mkv"), "movie")).movieDocument).toBe(join(dir, "movie.nfo"));
	});

	test("does not fold case through per-candidate exists checks when the listing is unavailable", async () => {
		const dir = join(root, "Unlisted Case (2026)");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "unlisted.case.mkv"), "x");
		writeFileSync(join(dir, "MOVIE.NFO"), "x");
		listingUnavailable = true;

		expect((await locateLocalNfoChain(join(dir, "unlisted.case.mkv"), "movie", { caseInsensitive: true })).movieDocument).toBeUndefined();
	});

	test("locates a directory entry named movie.nfo", async () => {
		const dir = join(root, "Directory Entry (2026)");
		mkdirSync(join(dir, "movie.nfo"), { recursive: true });
		writeFileSync(join(dir, "entry.mkv"), "x");

		expect((await locateLocalNfoChain(join(dir, "entry.mkv"), "movie")).movieDocument).toBe(join(dir, "movie.nfo"));
	});

	test("serves a deleted sidecar from the directory cache until it is invalidated", async () => {
		const dir = join(root, "Cached Movie (2026)");
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, "cached.mkv"), "x");
		const nfo = join(dir, "movie.nfo");
		writeFileSync(nfo, "x");

		expect((await locateLocalNfoChain(join(dir, "cached.mkv"), "movie")).movieDocument).toBe(nfo);
		rmSync(nfo);
		expect((await locateLocalNfoChain(join(dir, "cached.mkv"), "movie")).movieDocument).toBe(nfo);
		invalidateLocalNfoDirectoryCache(dir);
		expect((await locateLocalNfoChain(join(dir, "cached.mkv"), "movie")).movieDocument).toBeUndefined();
	});
});

describe("locateLocalNfoChain with threaded policy entries", () => {
	test("stops the upward series search at the threaded lookup depth", async () => {
		const series = join(root, "Depth Show (2025)");
		const season = join(series, "Season 01");
		mkdirSync(season, { recursive: true });
		writeFileSync(join(season, "E01.mkv"), "x");
		const grandParentDocument = join(root, "tvshow.nfo");
		writeFileSync(grandParentDocument, "x");
		const video = join(season, "E01.mkv");
		const entriesAt = (depth: number) => [
			{
				id: "p1",
				libraryId: "l1",
				path: root,
				isActive: true,
				nfoLookupDepth: depth,
				nfoCaseInsensitive: null,
				libraryNfoLookupDepth: null,
				libraryNfoCaseInsensitive: null,
			},
		];

		expect((await locateLocalNfoChain(video, "tv_show", { pathPolicyEntries: entriesAt(2) })).seriesDocument).toBeUndefined();
		expect((await locateLocalNfoChain(video, "tv_show", { pathPolicyEntries: entriesAt(3) })).seriesDocument).toBe(grandParentDocument);
	});

	test("still checks the episode directory itself at a threaded depth of 0", async () => {
		const series = join(root, "Zero Depth Show (2025)");
		const season = join(series, "Season 01");
		mkdirSync(season, { recursive: true });
		writeFileSync(join(season, "E01.mkv"), "x");
		const localSeriesDocument = join(season, "tvshow.nfo");
		writeFileSync(localSeriesDocument, "x");
		writeFileSync(join(series, "tvshow.nfo"), "x");
		const entries = [
			{
				id: "p1",
				libraryId: "l1",
				path: root,
				isActive: true,
				nfoLookupDepth: 0,
				nfoCaseInsensitive: null,
				libraryNfoLookupDepth: null,
				libraryNfoCaseInsensitive: null,
			},
		];

		expect((await locateLocalNfoChain(join(season, "E01.mkv"), "tv_show", { pathPolicyEntries: entries })).seriesDocument).toBe(
			localSeriesDocument,
		);
	});

	test("matches a mixed-case NFO only when the threaded entries enable case-insensitive names", async () => {
		const dir = join(root, "Entry Case Film (2026)");
		mkdirSync(dir, { recursive: true });
		const video = join(dir, "case.film.mkv");
		writeFileSync(video, "x");
		writeFileSync(join(dir, "CASE.FILM.NFO"), "x");
		const entriesAt = (caseInsensitive: boolean) => [
			{
				id: "p1",
				libraryId: "l1",
				path: root,
				isActive: true,
				nfoLookupDepth: null,
				nfoCaseInsensitive: caseInsensitive,
				libraryNfoLookupDepth: null,
				libraryNfoCaseInsensitive: null,
			},
		];

		expect((await locateLocalNfoChain(video, "movie", { pathPolicyEntries: entriesAt(true) })).movieDocument).toBe(
			join(dir, "CASE.FILM.NFO"),
		);
		expect((await locateLocalNfoChain(video, "movie", { pathPolicyEntries: entriesAt(false) })).movieDocument).toBeUndefined();
	});

	test("returns paths under a symlinked video directory", async () => {
		const realDir = join(root, "Linked Real (2026)");
		mkdirSync(realDir, { recursive: true });
		writeFileSync(join(realDir, "symlinked.film.mkv"), "x");
		writeFileSync(join(realDir, "movie.nfo"), "x");
		const linkDir = join(root, "Linked Alias (2026)");
		symlinkSync(realDir, linkDir, "dir");

		expect((await locateLocalNfoChain(join(linkDir, "symlinked.film.mkv"), "movie")).movieDocument).toBe(join(linkDir, "movie.nfo"));
	});
});

describe("directory listing weight and folded map", () => {
	test("weighs an exact-only listing without a folded map", () => {
		const listing = buildDirectoryNames(["Movie.NFO", "episode.mkv"]);

		expect(listing.folded).toBeUndefined();
		expect(weighDirectoryNames(listing)).toBe(168);
	});

	test("weighs a folded listing by its folded keys", () => {
		const listing = buildDirectoryNames(["Movie.NFO"]);
		listing.folded = new Map([["movie.nfo", "Movie.NFO"]]);

		expect(weighDirectoryNames(listing)).toBe(164);
	});
});
