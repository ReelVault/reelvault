import { describe, expect, test } from "bun:test";
import { JellyfinFormatAdapter } from "./jellyfin-format.adapter";

const adapter = new JellyfinFormatAdapter();

describe("JellyfinFormatAdapter season documents", () => {
	test("maps the season title, airdate and local poster", async () => {
		const document = await adapter.read({
			documentPath: "/media/Alien/Season 01/season01.nfo",
			content:
				"<season><title>Season One</title><premiered>2025-08-12</premiered><plot>The first batch.</plot><thumb>season01-poster.jpg</thumb></season>",
		});

		expect(document).toEqual({
			mediaKind: "season",
			identifiers: {},
			title: "Season One",
			releaseDate: "2025-08-12",
			overview: "The first batch.",
			artwork: { poster: { path: "/media/Alien/Season 01/season01-poster.jpg" } },
		});
	});

	test("classifies an NFO by the root it carries", async () => {
		expect(await adapter.read({ documentPath: "/x/season01.nfo", content: "<tvshow><title>T</title></tvshow>" })).toMatchObject({
			mediaKind: "series",
			title: "T",
		});
	});

	test("reads the Jellyfin art poster and tvdb identifier", async () => {
		const document = await adapter.read({
			documentPath: "/media/Alien/Season 01/season.nfo",
			content: "<season><title>Sezon 1</title><tvdbid>2165857</tvdbid><art><poster>/mnt/old/season01-poster.jpg</poster></art></season>",
		});

		expect(document?.identifiers).toEqual({ tvdb: "2165857" });
		expect(document?.artwork.poster).toEqual({ path: "/media/Alien/Season 01/season01-poster.jpg" });
	});
});
