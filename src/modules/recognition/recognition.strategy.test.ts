import { afterEach, describe, expect, test } from "bun:test";

import { mockModuleWithRealExports, restoreModuleMocks } from "../../../tests/helpers/module-mock.helper";
import { recognitionService, recognizeWithPluginHooks } from "./recognition.service";

const EPISODE_PATH = "/media/Series/Breaking Bad (2008)/Season 02/S02E01.mkv";

afterEach(() => {
	restoreModuleMocks();
});

describe("recognition strategy orderings", () => {
	test("auto keeps the categorized-series-first order", () => {
		expect(recognitionService.recognize(EPISODE_PATH, "auto")).toMatchObject({
			type: "tv_show",
			identity: { title: "Breaking Bad", year: 2008, season: 2, episode: 1 },
		});
	});

	test.each(["Season.3", "Season_3"])("a %s folder is the show's season, not its title", (folderName) => {
		expect(recognitionService.recognize(`/tv/Show/${folderName}/Show.S03E01.mkv`, "auto")).toMatchObject({
			type: "tv_show",
			identity: { title: "Show", season: 3, episode: 1 },
		});
	});

	test("series_first keeps the series-first order", () => {
		expect(recognitionService.recognize(EPISODE_PATH, "series_first")).toMatchObject({
			type: "tv_show",
			identity: { title: "Breaking Bad", season: 2, episode: 1 },
		});
	});

	test("movies_first recognizes from the movie folder before the season folder", () => {
		expect(recognitionService.recognize(EPISODE_PATH, "movies_first")).toMatchObject({
			type: "movie",
			identity: { title: "Season 02" },
		});
	});

	test("name_only ignores the folder chain and reads the file name", () => {
		expect(recognitionService.recognize(EPISODE_PATH, "name_only")).toMatchObject({
			type: "movie",
			identity: { title: "S02E01", season: 2, episode: 1 },
		});
	});

	test("recognizeWithPluginHooks reads the name_only strategy from threaded entries instead of the database", async () => {
		mockModuleWithRealExports("@/services/policies/library-policy.service", {
			resolveRecognitionStrategy: () => Promise.resolve("movies_first"),
		});
		const entries = [{ id: "p1", libraryId: "l1", path: "/media", isActive: true, recognitionStrategy: "name_only" as const }];

		await expect(recognizeWithPluginHooks(EPISODE_PATH, entries)).resolves.toMatchObject({
			type: "movie",
			identity: { title: "S02E01" },
		});
	});

	test("recognizeWithPluginHooks uses the strategy resolved for the media path", async () => {
		mockModuleWithRealExports("@/services/policies/library-policy.service", {
			resolveRecognitionStrategy: () => Promise.resolve("name_only"),
		});

		await expect(recognizeWithPluginHooks(EPISODE_PATH)).resolves.toMatchObject({
			type: "movie",
			identity: { title: "S02E01" },
		});
	});
});
