import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../tests/helpers/module-mock.helper";
import { useTempDir } from "../../../../tests/helpers/temp-dir.helper";
import { invalidateLocalNfoDirectoryCache, locateLocalNfoChain } from "./local-nfo.locator";
import { readSidecarMetadataHint } from "./local-sidecar.reader";

const tempDir = useTempDir("reelvault-nfo-policy-");
let policyDepth = 3;
let policyCaseInsensitive = false;

mockModuleWithRealExports("@/services/policies/library-policy.service", {
	resolveNfoLookupDepth: () => Promise.resolve(policyDepth),
	resolveNfoCaseInsensitive: () => Promise.resolve(policyCaseInsensitive),
});

beforeEach(() => {
	policyDepth = 3;
	policyCaseInsensitive = false;
	invalidateLocalNfoDirectoryCache();
});

afterAll(() => {
	restoreModuleMocks();
});

function seedSeries(root: string): string {
	const season = join(root, "Show (2020)", "Season 01");
	mkdirSync(season, { recursive: true });
	writeFileSync(join(season, "E01.mkv"), "x");
	writeFileSync(join(season, "E01.nfo"), "x");

	return join(season, "E01.mkv");
}

describe("local NFO locator policies", () => {
	test("a shallow lookup depth stops before the grandparent series document", async () => {
		const root = tempDir();
		const video = seedSeries(root);
		const grandParentDocument = join(root, "tvshow.nfo");
		writeFileSync(grandParentDocument, "x");

		policyDepth = 2;
		expect((await locateLocalNfoChain(video, "tv_show")).seriesDocument).toBeUndefined();

		policyDepth = 3;
		expect((await locateLocalNfoChain(video, "tv_show")).seriesDocument).toBe(grandParentDocument);
	});

	test("a lookup depth of 1 stops before the parent series document", async () => {
		const root = tempDir();
		const video = seedSeries(root);
		const parentDocument = join(root, "Show (2020)", "tvshow.nfo");
		writeFileSync(parentDocument, "x");

		policyDepth = 1;
		expect((await locateLocalNfoChain(video, "tv_show")).seriesDocument).toBeUndefined();

		policyDepth = 2;
		expect((await locateLocalNfoChain(video, "tv_show")).seriesDocument).toBe(parentDocument);
	});

	test("the resolved case policy matches a differently cased NFO without host defaults", async () => {
		const root = tempDir();
		const directory = join(root, "Case Film (2020)");
		mkdirSync(directory, { recursive: true });
		const video = join(directory, "case.film.mkv");
		writeFileSync(video, "x");
		writeFileSync(join(directory, "CASE.FILM.NFO"), "x");

		expect((await locateLocalNfoChain(video, "movie")).movieDocument).toBeUndefined();

		policyCaseInsensitive = true;
		expect((await locateLocalNfoChain(video, "movie")).movieDocument).toBe(join(directory, "CASE.FILM.NFO"));
	});

	test("the resolved case policy reads a mixed-case movie document from its real file name", async () => {
		const root = tempDir();
		const directory = join(root, "Upper Movie (2020)");
		mkdirSync(directory, { recursive: true });
		const video = join(directory, "upper.movie.mkv");
		writeFileSync(video, "x");
		writeFileSync(join(directory, "MOVIE.NFO"), "<movie><title>Upper Movie</title></movie>");

		policyCaseInsensitive = true;

		await expect(readSidecarMetadataHint(video, "movie")).resolves.toMatchObject({ title: "Upper Movie" });
	});

	test("the resolved case policy returns the real names of mixed-case episode and series documents", async () => {
		const root = tempDir();
		const series = join(root, "Upper Show (2020)");
		const season = join(series, "Season 01");
		mkdirSync(season, { recursive: true });
		writeFileSync(join(season, "SHOW.mkv"), "x");
		writeFileSync(join(season, "SHOW.NFO"), "<episodedetails><title>Upper Episode</title></episodedetails>");
		writeFileSync(join(series, "TVSHOW.NFO"), "<tvshow><title>Upper Show</title></tvshow>");

		policyCaseInsensitive = true;
		const chain = await locateLocalNfoChain(join(season, "SHOW.mkv"), "tv_show");

		expect(chain.episodeDocument).toBe(join(season, "SHOW.NFO"));
		expect(chain.seriesDocument).toBe(join(series, "TVSHOW.NFO"));

		policyCaseInsensitive = false;
		const strict = await locateLocalNfoChain(join(season, "SHOW.mkv"), "tv_show");

		expect(strict.episodeDocument).toBeUndefined();
		expect(strict.seriesDocument).toBeUndefined();
	});
});
