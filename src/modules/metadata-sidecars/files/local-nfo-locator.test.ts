import { beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { useTempDir } from "../../../../tests/helpers/temp-dir.helper";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { buildDirectoryNames, invalidateLocalNfoDirectoryCache, locateLocalNfoChain, weighDirectoryNames } from "./local-nfo.locator";

// The locator resolves path policies from the database; give it a migrated DB.
useTestDatabase();
const tempDir = useTempDir("reelvault-nfo-locator-");
let root: string;
let movieDir: string;
let seriesDir: string;
let seasonDir: string;

beforeEach(() => {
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
