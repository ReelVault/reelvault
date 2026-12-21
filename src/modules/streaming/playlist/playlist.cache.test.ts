import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { $ } from "bun";

import { SystemResourcesService } from "@/config/system-resources.service";

import { playlistCacheByteBudget, PlaylistFileCache, type PlaylistFileReadResult, weighPlaylistViews } from "./playlist.cache";

const dir = join(tmpdir(), `reelvault-playlist-cache-${crypto.randomUUID()}`);
const playlistPath = join(dir, "playlist.m3u8");

const playlistBody = `#EXTM3U
#EXT-X-TARGETDURATION:4
#EXT-X-MEDIA-SEQUENCE:0
#EXTINF:4.0,
segments/seg_0.m4s
#EXTINF:4.0,
segments/seg_1.m4s
`;

async function writePlaylist(body: string) {
	// Each describe block removes the directory in its afterAll, so every write recreates it.
	await mkdir(dir, { recursive: true });
	await writeFile(playlistPath, body);
	// Each rewrite changes the body length, so the (mtime, size) cache key can
	// never collide across writes — no waiting for a fresh mtime needed.
}

/** A failed read fails the test here, so the assertions after it cannot be skipped. */
function expectOk(result: PlaylistFileReadResult): Extract<PlaylistFileReadResult, { ok: true }> {
	if (!result.ok) throw new Error("expected the playlist read to succeed");

	return result;
}

/** A cache whose file reads are counted, so a test can pin how often the playlist file itself is read. */
function countingCache(raw: string) {
	let reads = 0;
	const cache = new PlaylistFileCache({
		getStats: async () => ({ mtimeMs: 42, size: raw.length }),
		readFile: () => {
			reads += 1;

			return { text: async () => raw };
		},
	});

	return { cache, reads: () => reads };
}

describe("playlist file cache", () => {
	afterAll(async () => {
		await $`rm -rf ${dir}`.quiet();
	});

	test("returns an empty analysis and the read error when the playlist does not exist", async () => {
		await mkdir(dir, { recursive: true });
		const cache = new PlaylistFileCache();

		const result = await cache.read("s1", join(dir, "missing.m3u8"), 4);

		expect(result.ok).toBe(false);
		expect(result.analysis.complete).toBe(false);
		expect(result.analysis.segments).toEqual([]);
	});

	test("parses the playlist and reuses the cached views while stats are unchanged", async () => {
		await writePlaylist(playlistBody);
		const cache = new PlaylistFileCache();

		const first = expectOk(await cache.read("s1", playlistPath, 4));
		const second = expectOk(await cache.read("s1", playlistPath, 4));

		expect(first.analysis.segments).toHaveLength(2);
		expect(second.playlist).toBe(first.playlist);
	});

	test("re-parses after each rewrite of the playlist", async () => {
		await writePlaylist(playlistBody);
		const cache = new PlaylistFileCache();
		await cache.read("s1", playlistPath, 4);

		const longerBody = `${playlistBody}#EXTINF:4.0,\nseg_2.m4s\n`;
		await writePlaylist(longerBody);
		const refreshed = expectOk(await cache.read("s1", playlistPath, 4));
		expect(refreshed.analysis.segments).toHaveLength(3);

		await writePlaylist(`${longerBody}#EXTINF:4.0,\nseg_3.m4s\n`);
		const afterNextRewrite = expectOk(await cache.read("s1", playlistPath, 4));
		expect(afterNextRewrite.analysis.segments).toHaveLength(4);
	});

	test("a changed segment duration invalidates the cached parse", async () => {
		await writePlaylist(playlistBody);
		const cache = new PlaylistFileCache();

		const first = expectOk(await cache.read("s1", playlistPath, 4));
		const second = expectOk(await cache.read("s1", playlistPath, 2));

		expect(second.playlist).not.toBe(first.playlist);
	});

	test("cache-busts segment URLs by generation so a seek cannot reuse old bytes", async () => {
		await writePlaylist(playlistBody);
		const cache = new PlaylistFileCache();
		const beforeSeek = expectOk(await cache.read("s1", playlistPath, 4, 1));
		const afterSeek = expectOk(await cache.read("s1", playlistPath, 4, 2));

		const beforeText = await beforeSeek.playlist.text();
		const afterText = await afterSeek.playlist.text();

		expect(beforeText).toContain("segments/seg_0.m4s?g=1");
		expect(afterText).toContain("segments/seg_0.m4s?g=2");
		expect(afterText).not.toContain("?g=1");
		expect(afterSeek.playlist).not.toBe(beforeSeek.playlist);
	});

	test("rewrites the init segment URI onto the segments route", async () => {
		await writePlaylist(["#EXTM3U", '#EXT-X-MAP:URI="init.mp4"', "#EXTINF:4.0,", "seg_0.m4s"].join("\n"));
		const cache = new PlaylistFileCache();

		const result = expectOk(await cache.read("s1", playlistPath, 4));
		const text = await result.playlist.text();

		expect(text).toContain('#EXT-X-MAP:URI="segments/init.mp4"');
		expect(text).not.toContain('#EXT-X-MAP:URI="init.mp4"');
	});

	test("leaves the playlist untouched when the init URI is already mapped", async () => {
		const text = '#EXT-X-MAP:URI="segments/init.mp4"';
		await writePlaylist(text);
		const cache = new PlaylistFileCache();

		const result = expectOk(await cache.read("s1", playlistPath, 4));

		expect(await result.playlist.text()).toBe(text);
	});
});

describe("playlist file cache rewrite corpus", () => {
	// Expected playlists are literal outputs of the legacy two-pass rewrite,
	// captured before the fused parse-and-rewrite scan replaced it: the fused
	// scan must reproduce them byte for byte, generation suffixes included.
	const corpus: Array<{
		name: string;
		body: string;
		generation: number | undefined;
		expectedPlaylist: string;
		expectedSegmentIndexes: number[];
	}> = [
		{
			name: "a basic playlist at generation 3",
			body: playlistBody,
			generation: 3,
			expectedPlaylist:
				"#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:4.0,\nsegments/seg_0.m4s?g=3\n#EXTINF:4.0,\nsegments/seg_1.m4s?g=3\n",
			expectedSegmentIndexes: [0, 1],
		},
		{
			name: "a basic playlist without a generation",
			body: playlistBody,
			generation: undefined,
			expectedPlaylist:
				"#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:4.0,\nsegments/seg_0.m4s\n#EXTINF:4.0,\nsegments/seg_1.m4s\n",
			expectedSegmentIndexes: [0, 1],
		},
		{
			name: "a CRLF playlist at generation 3",
			body: '#EXTM3U\r\n#EXT-X-TARGETDURATION:4\r\n#EXT-X-MAP:URI="init.mp4"\r\n#EXTINF:4.0,\r\nsegments/seg_0.m4s?token=abc\r\n\r\n#EXTINF:4.0,\r\nsegments/seg_1.m4s\r\n#EXT-X-ENDLIST\r\n',
			generation: 3,
			expectedPlaylist:
				'#EXTM3U\r\n#EXT-X-TARGETDURATION:4\r\n#EXT-X-MAP:URI="segments/init.mp4?g=3"\r\n#EXTINF:4.0,\r\nsegments/seg_0.m4s?token=abc&g=3\r\n\r\n#EXTINF:4.0,\r\nsegments/seg_1.m4s?g=3\r\n#EXT-X-ENDLIST\r\n',
			expectedSegmentIndexes: [0, 1],
		},
		{
			name: "a CRLF playlist without a generation still remaps the init URI",
			body: '#EXTM3U\r\n#EXT-X-TARGETDURATION:4\r\n#EXT-X-MAP:URI="init.mp4"\r\n#EXTINF:4.0,\r\nsegments/seg_0.m4s?token=abc\r\n\r\n#EXTINF:4.0,\r\nsegments/seg_1.m4s\r\n#EXT-X-ENDLIST\r\n',
			generation: undefined,
			expectedPlaylist:
				'#EXTM3U\r\n#EXT-X-TARGETDURATION:4\r\n#EXT-X-MAP:URI="segments/init.mp4"\r\n#EXTINF:4.0,\r\nsegments/seg_0.m4s?token=abc\r\n\r\n#EXTINF:4.0,\r\nsegments/seg_1.m4s\r\n#EXT-X-ENDLIST\r\n',
			expectedSegmentIndexes: [0, 1],
		},
		{
			name: "mixed tags and duplicate URIs at generation 3",
			body: '#EXTM3U\n#EXT-X-MAP:URI="init.mp4"\n#EXT-X-MAP:URI="init.mp4"\n#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example/key.bin?k=1"\n#EXT-X-MEDIA:TYPE=AUDIO,URI="audio.m3u8",GROUP-ID="aud"\n#EXT-X-SESSION-DATA:DATA-ID="x",URI="init.mp4",URI="other.m3u8?x=1"\n#EXTINF:4.000,\nseg_0.m4s\n#EXTINF:4.000,\nseg_0.m4s\n#EXTINF:4.000,\ninit.mp4\n#EXT-X-MAP:URI="init.mp4?x=1"\n#EXT-X-MAP:URI=""\n#EXT-X-DISCONTINUITY\n#EXTINF:4.000,\nseg_1.m4s\n#EXT-X-ENDLIST\n',
			generation: 3,
			expectedPlaylist:
				'#EXTM3U\n#EXT-X-MAP:URI="segments/init.mp4?g=3"\n#EXT-X-MAP:URI="segments/init.mp4?g=3"\n#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example/key.bin?k=1&g=3"\n#EXT-X-MEDIA:TYPE=AUDIO,URI="audio.m3u8?g=3",GROUP-ID="aud"\n#EXT-X-SESSION-DATA:DATA-ID="x",URI="segments/init.mp4?g=3",URI="other.m3u8?x=1&g=3"\n#EXTINF:4.000,\nseg_0.m4s?g=3\n#EXTINF:4.000,\nseg_0.m4s?g=3\n#EXTINF:4.000,\ninit.mp4?g=3\n#EXT-X-MAP:URI="init.mp4?x=1&g=3"\n#EXT-X-MAP:URI=""\n#EXT-X-DISCONTINUITY\n#EXTINF:4.000,\nseg_1.m4s?g=3\n#EXT-X-ENDLIST\n',
			expectedSegmentIndexes: [0, 1],
		},
		{
			name: "URI-less and garbage lines at generation 3",
			body: '#EXTM3U\n\n   \n\t\n#EXTINF:4.0,\n  seg_9.m4s\n#EXTINF:4.0,\nseg_8.m4s  \ngarbage line here\n#EXTINF:4.0,\nseg_7.m4s\n  URI="init.mp4"\nURI="init.mp4"\n# a comment URI="init.mp4" tail\n',
			generation: 3,
			expectedPlaylist:
				'#EXTM3U\n\n   \n\t\n#EXTINF:4.0,\n  seg_9.m4s\n#EXTINF:4.0,\nseg_8.m4s  ?g=3\ngarbage line here?g=3\n#EXTINF:4.0,\nseg_7.m4s?g=3\n  URI="segments/init.mp4?g=3"\nURI="segments/init.mp4?g=3"&g=3\n# a comment URI="segments/init.mp4?g=3" tail\n',
			expectedSegmentIndexes: [7, 8, 9],
		},
		{
			name: "a header-only playlist with no segments at generation 3",
			body: "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-ENDLIST\n",
			generation: 3,
			expectedPlaylist: "#EXTM3U\n#EXT-X-TARGETDURATION:4\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-ENDLIST\n",
			expectedSegmentIndexes: [],
		},
		{
			name: "trailing garbage with an unterminated URI at generation 3",
			body: '#EXTM3U\n#EXTINF:4,\nseg_0.m4s\n#EXT-X-ENDLIST\nGARBAGE!!!\ntruncated URI="init.mp4',
			generation: 3,
			expectedPlaylist: '#EXTM3U\n#EXTINF:4,\nseg_0.m4s?g=3\n#EXT-X-ENDLIST\nGARBAGE!!!?g=3\ntruncated URI="init.mp4?g=3',
			expectedSegmentIndexes: [0],
		},
		{
			name: "a quoted URI spanning lines at generation 3",
			body: '#EXTM3U\n#EXT-X-MAP:URI="init\n.mp4"\n#EXTINF:4,\nseg_0.m4s\n',
			generation: 3,
			expectedPlaylist: '#EXTM3U\n#EXT-X-MAP:URI="init\n.mp4?g=3"&g=3\n#EXTINF:4,\nseg_0.m4s?g=3\n',
			expectedSegmentIndexes: [0],
		},
		{
			name: "segment queries at generation 3",
			body: '#EXTINF:4,\nsegments/seg_0.m4s?token=abc&x=1\n#EXTINF:4,\nseg_1.m4s?\n#EXTINF:4,\nseg_2.m4s?x=URI="init.mp4"\n',
			generation: 3,
			expectedPlaylist:
				'#EXTINF:4,\nsegments/seg_0.m4s?token=abc&x=1&g=3\n#EXTINF:4,\nseg_1.m4s?&g=3\n#EXTINF:4,\nseg_2.m4s?x=URI="segments/init.mp4?g=3"&g=3\n',
			expectedSegmentIndexes: [0, 1, 2],
		},
		{
			name: "carriage returns inside a line at generation 3",
			body: "#EXTINF:4,\nseg_1.m4s?x\rfoo\n#EXTINF:4,\nseg_3.m4s\rseg_4.m4s\n#EXTINF:4,\rseg_5.m4s\r",
			generation: 3,
			expectedPlaylist: "#EXTINF:4,\nseg_1.m4s?x&g=3\rfoo?g=3\n#EXTINF:4,\nseg_3.m4s?g=3\rseg_4.m4s?g=3\n#EXTINF:4,\rseg_5.m4s?g=3\r",
			expectedSegmentIndexes: [],
		},
		{
			name: "an empty playlist at generation 3",
			body: "",
			generation: 3,
			expectedPlaylist: "",
			expectedSegmentIndexes: [],
		},
	];

	for (const row of corpus) {
		test(`returns the corpus playlist, raw text and analysis for ${row.name}`, async () => {
			const { cache } = countingCache(row.body);

			const result = expectOk(await cache.read("s1", playlistPath, 4, row.generation));

			expect(result.raw).toBe(row.body);
			expect(await result.playlist.text()).toBe(row.expectedPlaylist);
			expect(result.analysis.segments.map((segment) => segment.index)).toEqual(row.expectedSegmentIndexes);
		});
	}
});

describe("playlist file cache read counts, eviction and invalidation", () => {
	test("reads the playlist file once for five reads at one generation", async () => {
		const { cache, reads } = countingCache(playlistBody);

		const first = expectOk(await cache.read("s1", playlistPath, 4, 7));
		let last = first;
		for (let i = 0; i < 4; i++) last = expectOk(await cache.read("s1", playlistPath, 4, 7));

		expect(reads()).toBe(1);
		expect(last.playlist).toBe(first.playlist);
		expect(last.analysis.segments).toHaveLength(2);
	});

	test("re-reads the playlist file once when the generation bumps between reads", async () => {
		const { cache, reads } = countingCache(playlistBody);

		await cache.read("s1", playlistPath, 4, 1);
		await cache.read("s1", playlistPath, 4, 1);
		const afterBump = expectOk(await cache.read("s1", playlistPath, 4, 2));
		await cache.read("s1", playlistPath, 4, 2);

		expect(reads()).toBe(2);
		expect(afterBump.analysis.segments).toHaveLength(2);
		expect(await afterBump.playlist.text()).toContain("seg_0.m4s?g=2");
	});

	test("re-reads the playlist file on every read when generation alternates with undefined", async () => {
		const { cache, reads } = countingCache(playlistBody);
		const sequence: Array<number | undefined> = [3, undefined, 3, undefined, 3];

		let last: Extract<PlaylistFileReadResult, { ok: true }> | undefined;
		for (const generation of sequence) last = expectOk(await cache.read("s1", playlistPath, 4, generation));

		expect(reads()).toBe(5);
		expect(last?.analysis.segments).toHaveLength(2);
	});

	test("evicts the least recently used session once maxEntries is reached", async () => {
		await writePlaylist(playlistBody);
		const cache = new PlaylistFileCache({ maxEntries: 2 });
		const s1 = expectOk(await cache.read("s1", playlistPath, 4));
		const s2 = expectOk(await cache.read("s2", playlistPath, 4));
		await cache.read("s1", playlistPath, 4); // s1 is now the most recently used
		await cache.read("s3", playlistPath, 4); // evicts s2, the least recently used

		const s1Again = expectOk(await cache.read("s1", playlistPath, 4));
		const s2Again = expectOk(await cache.read("s2", playlistPath, 4));

		expect(s1Again.playlist).toBe(s1.playlist);
		expect(s2Again.playlist).not.toBe(s2.playlist);
	});

	test("evicts the oldest playlist once the byte budget is spent and keeps the newest", async () => {
		await writePlaylist(playlistBody);
		// One playlistBody entry weighs 944 bytes; two cannot fit in 1,400.
		const cache = new PlaylistFileCache({ maxWeight: 1_400 });
		const s1 = expectOk(await cache.read("s1", playlistPath, 4));
		const s2 = expectOk(await cache.read("s2", playlistPath, 4));

		const s2Again = expectOk(await cache.read("s2", playlistPath, 4));
		const s1Again = expectOk(await cache.read("s1", playlistPath, 4));

		expect(s2Again.playlist).toBe(s2.playlist);
		expect(s1Again.playlist).not.toBe(s1.playlist);
	});

	test("invalidate forces the next read of a session to re-parse", async () => {
		await writePlaylist(playlistBody);
		const cache = new PlaylistFileCache();
		const first = expectOk(await cache.read("s1", playlistPath, 4));

		cache.invalidate("s1");
		const afterInvalidate = expectOk(await cache.read("s1", playlistPath, 4));

		expect(afterInvalidate.playlist).not.toBe(first.playlist);
	});
});

describe("playlist file cache weight and byte budget", () => {
	test("charges the raw text, the rewritten blob, each parsed segment and range, plus the entry overhead", () => {
		const views = {
			raw: "abc\ndef",
			playlist: new Blob(["12345"]),
			analysis: {
				complete: true,
				segments: [
					{ index: 0, startTime: 0, endTime: 4, duration: 4 },
					{ index: 1, startTime: 4, endTime: 8, duration: 4 },
				],
				ranges: [{ startTime: 0, endTime: 8, startSegment: 0, endSegment: 1, segmentCount: 2 }],
				bufferedSeconds: 8,
				bufferedUntil: 8,
			},
		};

		// 512 overhead + 7 raw bytes + 5 blob bytes + 2 segments and 1 range at 64 bytes each.
		expect(weighPlaylistViews(views)).toBe(716);
	});

	test("counts a non-ASCII raw text at its UTF-8 byte length", () => {
		const views = {
			raw: "\u00e9\u20ac",
			playlist: new Blob(["ab"]),
			analysis: { complete: false, segments: [], ranges: [], bufferedSeconds: 0, bufferedUntil: 0 },
		};

		// 512 overhead + 5 UTF-8 bytes (2 for U+00E9, 3 for U+20AC) + 2 blob bytes.
		expect(weighPlaylistViews(views)).toBe(519);
	});

	test("scales the byte budget with installed RAM and caps it", () => {
		const atGiB = (gib: number) => new SystemResourcesService({ totalMemoryKiB: () => gib * 1024 * 1024 });

		expect(playlistCacheByteBudget(atGiB(0.5))).toBe(2_097_152);
		expect(playlistCacheByteBudget(atGiB(1))).toBe(4_194_304);
		expect(playlistCacheByteBudget(atGiB(2))).toBe(8_388_608);
		expect(playlistCacheByteBudget(atGiB(4))).toBe(16_777_216);
		expect(playlistCacheByteBudget(atGiB(8))).toBe(33_554_432);
		expect(playlistCacheByteBudget(atGiB(32))).toBe(33_554_432);
		expect(playlistCacheByteBudget(new SystemResourcesService({ totalMemoryKiB: () => undefined }))).toBe(8_388_608);
	});
});
