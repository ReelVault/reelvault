import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdirSync, statSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { SystemResourcesService } from "@/config/system-resources.service";
import { metadataSidecarsService } from "@/modules/metadata-sidecars/metadata-sidecars.service";
import { MIB } from "@/utils/bytes/bytes.utils";

import { budgetsFromMemory } from "../../../../tests/helpers/budgets.helper";
import { useTempDir } from "../../../../tests/helpers/temp-dir.helper";
import { sidecarDocumentCacheBudget } from "./local-sidecar-document.cache";
import { invalidateSidecarDocumentCache, readSidecarMetadataHint } from "./local-sidecar.reader";

const tempDir = useTempDir("reelvault-nfo-hint-");
let root: string;
let movieDir: string;
let seriesDir: string;
let seasonDir: string;

const MOVIE_NFO = `<movie>
	<title>Backrooms</title>
	<originaltitle>The Backrooms</originaltitle>
	<year>2026</year>
	<premiered>2026-01-15</premiered>
	<plot>Found footage.</plot>
	<imdb_id>tt0123456</imdb_id>
	<tmdbid>42424</tmdbid>
	<genre>Horror</genre>
	<genre>Mystery</genre>
	<ratings><rating name="imdb"><value>7.5</value><votes>1200</votes></rating></ratings>
	<art><poster>folder.jpg</poster><fanart>backdrop.jpg</fanart></art>
</movie>`;

const TVSHOW_NFO = `<tvshow>
	<title>Obcy: Ziemia</title>
	<year>2025</year>
	<imdbid>tt21058606</imdbid>
	<art><poster>folder.jpg</poster></art>
</tvshow>`;

const SEASON_NFO = `<season>
	<title>Season One</title>
	<premiered>2025-08-12</premiered>
	<thumb>season01-poster.jpg</thumb>
</season>`;

const EPISODE_NFO = `<episodedetails>
	<title>In Space, No One…</title>
	<aired>2025-08-12</aired>
	<imdbid>tt1001</imdbid>
	<thumb>e03-thumb.jpg</thumb>
</episodedetails>`;

beforeEach(() => {
	root = tempDir();
	movieDir = join(root, "Backrooms (2026)");
	seriesDir = join(root, "Alien Earth (2025)");
	seasonDir = join(seriesDir, "Season 01");
	mkdirSync(movieDir, { recursive: true });
	mkdirSync(seasonDir, { recursive: true });
	writeFileSync(join(movieDir, "movie.nfo"), MOVIE_NFO);
	writeFileSync(join(movieDir, "folder.jpg"), "x");
	writeFileSync(join(movieDir, "backdrop.jpg"), "x");
	writeFileSync(join(seriesDir, "tvshow.nfo"), TVSHOW_NFO);
	writeFileSync(join(seriesDir, "folder.jpg"), "x");
	writeFileSync(join(seasonDir, "season01.nfo"), SEASON_NFO);
	writeFileSync(join(seasonDir, "season01-poster.jpg"), "x");
	writeFileSync(join(seasonDir, "e03.nfo"), EPISODE_NFO);
	writeFileSync(join(seasonDir, "e03-thumb.jpg"), "x");
	invalidateSidecarDocumentCache();
});

describe("readSidecarMetadataHint", () => {
	test("reads the movie document including the underscore imdb_id variant", async () => {
		const hint = await readSidecarMetadataHint(join(movieDir, "Backrooms.2026.mkv"), "movie");

		expect(hint?.identifiers).toEqual({ imdb: "tt0123456", tmdb: "42424" });
		expect(hint?.title).toBe("Backrooms");
		expect(hint?.year).toBe(2026);
		expect(hint?.genres).toEqual(["Horror", "Mystery"]);
		expect(hint?.posterPath).toBe(join(movieDir, "folder.jpg"));
		expect(hint?.backdropPath).toBe(join(movieDir, "backdrop.jpg"));
	});

	test("merges series, season and episode documents for a tv_show file", async () => {
		const hint = await readSidecarMetadataHint(join(seasonDir, "e03.mkv"), "tv_show");

		expect(hint?.identifiers).toEqual({ imdb: "tt21058606" });
		expect(hint?.title).toBe("Obcy: Ziemia");
		expect(hint?.posterPath).toBe(join(seriesDir, "folder.jpg"));
		expect(hint?.seasonName).toBe("Season One");
		expect(hint?.seasonPosterPath).toBe(join(seasonDir, "season01-poster.jpg"));
		expect(hint?.episodeName).toBe("In Space, No One…");
		expect(hint?.episodeThumbnailPath).toBe(join(seasonDir, "e03-thumb.jpg"));
	});

	test("returns undefined for a file without sidecar documents", async () => {
		writeFileSync(join(root, "lonely.mkv"), "x");

		await expect(readSidecarMetadataHint(join(root, "lonely.mkv"), "movie")).resolves.toBeUndefined();
	});

	test("drops artwork a symlink resolves outside the document's directory", async () => {
		const outside = join(root, "outside.jpg");
		writeFileSync(outside, "x");
		unlinkSync(join(movieDir, "folder.jpg"));
		symlinkSync(outside, join(movieDir, "folder.jpg"));

		const hint = await readSidecarMetadataHint(join(movieDir, "Backrooms.2026.mkv"), "movie");

		expect(hint?.posterPath).toBeUndefined();
		expect(hint?.backdropPath).toBe(join(movieDir, "backdrop.jpg"));
	});
});

describe("sidecar document caching", () => {
	test("parses the shared series and season NFO once across a season of episodes", async () => {
		const seriesDir = join(root, "cached-season");
		const episodesDir = join(seriesDir, "Season 02");
		mkdirSync(episodesDir, { recursive: true });
		const seriesNfo = join(seriesDir, "tvshow.nfo");
		const seasonNfo = join(episodesDir, "season02.nfo");
		writeFileSync(seriesNfo, "<tvshow><title>Shared Show</title><imdbid>tt2222222</imdbid></tvshow>");
		writeFileSync(seasonNfo, "<season><title>Shared Season</title></season>");
		for (let episode = 1; episode <= 12; episode++) {
			writeFileSync(join(episodesDir, `e${episode}.nfo`), `<episodedetails><title>Episode ${episode}</title></episodedetails>`);
		}

		const readSpy = spyOn(metadataSidecarsService, "readDocument");
		try {
			const hints = await Promise.all(
				Array.from({ length: 12 }, (_, index) => readSidecarMetadataHint(join(episodesDir, `e${index + 1}.mkv`), "tv_show")),
			);

			expect(hints.map((hint) => hint?.title)).toEqual(Array.from({ length: 12 }, () => "Shared Show"));
			expect(hints.map((hint) => hint?.seasonName)).toEqual(Array.from({ length: 12 }, () => "Shared Season"));
			expect(hints[11]?.episodeName).toBe("Episode 12");

			const readsPerPath = new Map<string, number>();
			for (const [documentPath] of readSpy.mock.calls) readsPerPath.set(documentPath, (readsPerPath.get(documentPath) ?? 0) + 1);
			expect(readsPerPath.get(seriesNfo)).toBe(1);
			expect(readsPerPath.get(seasonNfo)).toBe(1);
			expect(readsPerPath.get(join(episodesDir, "e12.nfo"))).toBe(1);
		} finally {
			readSpy.mockRestore();
		}
	});

	test("reflects a rewritten NFO once its version signature changes", async () => {
		const seriesDir = join(root, "rewritten-nfo");
		const episodesDir = join(seriesDir, "Season 01");
		mkdirSync(episodesDir, { recursive: true });
		const seriesNfo = join(seriesDir, "tvshow.nfo");
		writeFileSync(seriesNfo, "<tvshow><title>Before Rewrite</title></tvshow>");
		const video = join(episodesDir, "e01.mkv");

		expect((await readSidecarMetadataHint(video, "tv_show"))?.title).toBe("Before Rewrite");

		writeFileSync(seriesNfo, "<tvshow><title>After Rewrite</title></tvshow>");
		const later = new Date(1_800_000_000_000);
		utimesSync(seriesNfo, later, later);

		expect((await readSidecarMetadataHint(video, "tv_show"))?.title).toBe("After Rewrite");
	});

	test("serves a rewritten NFO after invalidation even when its signature is unchanged", async () => {
		const seriesDir = join(root, "invalidated-nfo");
		const episodesDir = join(seriesDir, "Season 01");
		mkdirSync(episodesDir, { recursive: true });
		const seriesNfo = join(seriesDir, "tvshow.nfo");
		writeFileSync(seriesNfo, "<tvshow><title>Before Edit</title></tvshow>");
		const video = join(episodesDir, "e01.mkv");

		expect((await readSidecarMetadataHint(video, "tv_show"))?.title).toBe("Before Edit");

		// Same byte length and the same pinned mtime: the cache key does not change.
		const { mtimeMs } = statSync(seriesNfo);
		writeFileSync(seriesNfo, "<tvshow><title>After Edit!</title></tvshow>");
		const pinned = new Date(mtimeMs);
		utimesSync(seriesNfo, pinned, pinned);

		expect((await readSidecarMetadataHint(video, "tv_show"))?.title).toBe("Before Edit");
		invalidateSidecarDocumentCache(seriesNfo);
		expect((await readSidecarMetadataHint(video, "tv_show"))?.title).toBe("After Edit!");
	});
});

describe("sidecar document cache budget", () => {
	test("sizes the sidecar-document byte budget from installed RAM", () => {
		expect(budgetsFromMemory(sidecarDocumentCacheBudget, [1, 2, 32])).toEqual([4 * MIB, 8 * MIB, 8 * MIB]);
		expect(sidecarDocumentCacheBudget(new SystemResourcesService({ totalMemoryKiB: () => undefined }))).toBe(4 * MIB);
	});
});
