import { describe, expect, test } from "bun:test";
import { JellyfinFormatAdapter } from "./jellyfin-format.adapter";

const adapter = new JellyfinFormatAdapter();

describe("JellyfinFormatAdapter series documents", () => {
	test("maps the series fields, identifiers and artwork", async () => {
		const document = await adapter.read({
			documentPath: "/media/Show/tvshow.nfo",
			content:
				"<tvshow><title>The Expanse</title><originaltitle>Original</originaltitle><year>2015</year><premiered>2015-12-14</premiered><plot>The plot</plot><status>Ended</status><tmdbid>1408</tmdbid><art><fanart>fanart.jpg</fanart></art></tvshow>",
		});

		expect(document).toEqual({
			mediaKind: "series",
			identifiers: { tmdb: "1408" },
			title: "The Expanse",
			originalTitle: "Original",
			year: 2015,
			releaseDate: "2015-12-14",
			overview: "The plot",
			status: "Ended",
			artwork: { backdrop: { path: "/media/Show/fanart.jpg" } },
		});
	});

	test("classifies an NFO by the root it carries and rejects malformed XML", async () => {
		expect(await adapter.read({ documentPath: "/media/Show/tvshow.nfo", content: "<movie><title>T</title></movie>" })).toMatchObject({
			mediaKind: "movie",
			title: "T",
		});
		expect(await adapter.read({ documentPath: "/media/Show/tvshow.nfo", content: "<tvshow><title>broken</tvshow>" })).toBeNull();
	});
});
