import { describe, expect, test } from "bun:test";

import { parseSegments } from "./load.utils";

// The shape the server serves: fMP4 segments, each URI cache-busted with the
// session generation, plus the init map.
const FMP4_PLAYLIST = `#EXTM3U
#EXT-X-VERSION:7
#EXT-X-TARGETDURATION:10
#EXT-X-MEDIA-SEQUENCE:0
#EXT-X-PLAYLIST-TYPE:EVENT
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-MAP:URI="segments/init.mp4?g=1"
#EXTINF:10.416667,
segments/seg_0.m4s?g=1
#EXTINF:6.0,
segments/seg_1.m4s?g=1
#EXT-X-ENDLIST
`;

describe("parseSegments", () => {
	test("reads fMP4 segment lines that carry the session generation", () => {
		expect(parseSegments(FMP4_PLAYLIST)).toEqual(["seg_0.m4s?g=1", "seg_1.m4s?g=1"]);
	});

	test("reads a legacy MPEG-TS segment line", () => {
		expect(parseSegments("#EXTM3U\nsegments/seg_0.ts\n")).toEqual(["seg_0.ts"]);
	});

	test("ignores playlist tags and the init map", () => {
		expect(parseSegments(FMP4_PLAYLIST)).toHaveLength(2);
	});
});
