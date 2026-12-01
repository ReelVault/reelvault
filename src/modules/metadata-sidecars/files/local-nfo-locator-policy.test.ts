import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../tests/helpers/module-mock.helper";
import { useTempDir } from "../../../../tests/helpers/temp-dir.helper";
import { invalidateLocalNfoDirectoryCache, locateLocalNfoChain } from "./local-nfo.locator";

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

	test("the resolved case policy matches a differently cased NFO without host defaults", async () => {
		const root = tempDir();
		const directory = join(root, "Case Film (2020)");
		mkdirSync(directory, { recursive: true });
		const video = join(directory, "case.film.mkv");
		writeFileSync(video, "x");
		writeFileSync(join(directory, "CASE.FILM.NFO"), "x");

		expect((await locateLocalNfoChain(video, "movie")).movieDocument).toBeUndefined();

		policyCaseInsensitive = true;
		expect((await locateLocalNfoChain(video, "movie")).movieDocument).toBe(join(directory, "case.film.nfo"));
	});
});
