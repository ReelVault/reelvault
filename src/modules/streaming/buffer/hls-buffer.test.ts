import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { systemSettingsStore } from "@/config/system-settings.store";
import {
	calculateBufferProgress,
	getBufferedSeekStart,
	isPositionBuffered,
	parseHlsBuffer,
	parseHlsBufferWithRewrite,
} from "@/modules/streaming/buffer/hls-buffer.utils";
import type { HlsBufferAnalysis, HlsBufferedSegment, HlsBufferRange } from "@/modules/streaming/streaming.types";

// The pre-scan parser (split/trim/regex/Map), kept as the equality oracle
// for the corpus below: the index scan must reproduce it exactly.
const REFERENCE_LINE_SEPARATOR_PATTERN = /\r?\n/;
const REFERENCE_DURATION_PATTERN = /^#EXTINF:([\d.]+)/;
const REFERENCE_SEGMENT_URI_PATTERN = /(?:^|\/)seg_(\d+)\.m4s(?:\?.*)?$/;

function referenceHlsBufferAnalysis(playlist: string, segmentDuration: number): HlsBufferAnalysis {
	const uniqueByIndex = new Map<number, HlsBufferedSegment>();
	let pendingDuration: number | null = null;
	let complete = false;

	for (const rawLine of playlist.split(REFERENCE_LINE_SEPARATOR_PATTERN)) {
		const line = rawLine.trim();
		if (!line) continue;

		if (line === "#EXT-X-ENDLIST") {
			complete = true;
			continue;
		}

		const durationMatch = REFERENCE_DURATION_PATTERN.exec(line);
		if (durationMatch) {
			const duration = Number(durationMatch[1]);
			pendingDuration = Number.isFinite(duration) ? duration : null;
			continue;
		}

		if (line.startsWith("#") || pendingDuration === null) continue;

		const segmentIndexMatch = REFERENCE_SEGMENT_URI_PATTERN.exec(line);
		const segmentIndex = segmentIndexMatch === null ? null : Number(segmentIndexMatch[1]);
		const duration = pendingDuration;
		pendingDuration = null;
		if (segmentIndex === null) continue;

		const startTime = segmentIndex * segmentDuration;
		uniqueByIndex.set(segmentIndex, {
			index: segmentIndex,
			startTime,
			endTime: startTime + duration,
			duration,
		});
	}

	const uniqueSegments = [...uniqueByIndex.values()].toSorted((left, right) => left.index - right.index);
	const ranges = referenceBufferRanges(uniqueSegments);

	return {
		complete,
		segments: uniqueSegments,
		ranges,
		bufferedSeconds: uniqueSegments.reduce((total, segment) => total + segment.duration, 0),
		bufferedUntil: ranges.at(-1)?.endTime ?? 0,
	};
}

function referenceBufferRanges(segments: readonly HlsBufferedSegment[]): HlsBufferRange[] {
	const ranges: HlsBufferRange[] = [];
	for (const segment of segments) {
		const lastRange = ranges.at(-1);
		if (lastRange && segment.index === lastRange.endSegment + 1) {
			lastRange.endSegment = segment.index;
			lastRange.endTime = segment.endTime;
			lastRange.segmentCount++;
			continue;
		}

		ranges.push({
			startTime: segment.startTime,
			endTime: segment.endTime,
			startSegment: segment.index,
			endSegment: segment.index,
			segmentCount: 1,
		});
	}

	return ranges;
}

const equalityCases = [
	{ name: "an empty playlist", playlist: "", segmentDuration: 6 },
	{
		name: "a header-only playlist",
		playlist: ["#EXTM3U", "#EXT-X-VERSION:7", "#EXT-X-TARGETDURATION:4", "#EXT-X-MEDIA-SEQUENCE:0", "#EXT-X-ENDLIST"].join("\n"),
		segmentDuration: 4,
	},
	{
		name: "a CRLF playlist with a BOM and blank lines",
		playlist:
			"\uFEFF#EXTM3U\r\n#EXT-X-TARGETDURATION:6\r\n\r\n#EXTINF:6.000,\r\nseg_0.m4s\r\n#EXTINF:6.000,\r\nseg_1.m4s\r\n#EXT-X-ENDLIST\r\n",
		segmentDuration: 6,
	},
	{
		name: "lines padded with spaces, tabs and unicode spaces",
		playlist: "  \t#EXTINF:4.5,  \n\t seg_2.m4s \t\n\u00A0#EXTINF:4,\u3000\n\u2003seg_7.m4s\u202F\n",
		segmentDuration: 4,
	},
	{
		name: "discontinuity, byte-range, map and key tags between EXTINF and its URI",
		playlist: [
			"#EXTM3U",
			"#EXTINF:4.000,",
			"#EXT-X-DISCONTINUITY",
			"#EXT-X-BYTERANGE:100@0",
			"seg_1.m4s",
			"#EXTINF:4.000,",
			'#EXT-X-MAP:URI="init.mp4"',
			'#EXT-X-KEY:METHOD=AES-128,URI="https://keys.example/seg_9.m4s?k=1"',
			"seg_2.m4s",
			"#EXT-X-DISCONTINUITY",
			"#EXTINF:4.000,",
			"seg_3.m4s",
		].join("\n"),
		segmentDuration: 4,
	},
	{
		name: "malformed EXTINF durations",
		playlist: [
			"#EXTINF:.,",
			"seg_0.m4s",
			"#EXTINF:4,",
			"seg_1.m4s",
			"#EXTINF:1.2.3,",
			"seg_2.m4s",
			"#EXTINF:.5,",
			"seg_3.m4s",
			"#EXTINF:4.,",
			"seg_4.m4s",
			"#EXTINF:",
			"seg_5.m4s",
			"#EXTINF: 4,",
			"seg_6.m4s",
			"#EXTINF:4abc",
			"seg_7.m4s",
		].join("\n"),
		segmentDuration: 6,
	},
	{
		name: "a second EXTINF replacing the pending duration and a non-segment URI consuming it",
		playlist: ["#EXTINF:4,", "#EXTINF:9,", "seg_1.m4s", "seg_2.m4s", "#EXTINF:4,", "init.mp4", "seg_3.m4s", "#EXTINF:4,", "seg_4.m4s"].join(
			"\n",
		),
		segmentDuration: 6,
	},
	{
		name: "out-of-order segments with duplicate indices",
		playlist: [
			"#EXTINF:4,",
			"seg_9.m4s",
			"#EXTINF:4,",
			"seg_2.m4s",
			"#EXTINF:7,",
			"seg_9.m4s",
			"#EXTINF:3,",
			"seg_2.m4s",
			"#EXTINF:1,",
			"seg_5.m4s",
		].join("\n"),
		segmentDuration: 6,
	},
	{
		name: "URI paths, queries, leading zeros and decoy segment names",
		playlist: [
			"#EXTINF:4,",
			"/path/to/seg_12.m4s?token=abc&x=1",
			"#EXTINF:4,",
			"seg_001.m4s",
			"#EXTINF:4,",
			"xseg_3.m4s",
			"#EXTINF:4,",
			"seg_4.m4s.bak",
			"#EXTINF:4,",
			"seg_999.m4s/seg_5.m4s",
			"#EXTINF:4,",
			"seg_6.m4s?seg_9.m4s",
		].join("\n"),
		segmentDuration: 4,
	},
	{
		name: "a query tail stopped by a carriage return inside the line",
		playlist: ["#EXTINF:4,", "seg_1.m4s?x\rfoo", "#EXTINF:4,", "seg_1.m4s?x\r/seg_8.m4s", "#EXTINF:4,", "seg_2.m4s"].join("\n"),
		segmentDuration: 4,
	},
	{
		name: "ENDLIST matching exactly, with a pending duration surviving it",
		playlist: ["#EXTINF:4,", "#EXT-X-ENDLIST ", "seg_0.m4s", "#EXTINF:4,", "seg_1.m4s", "#EXT-X-ENDLISTX", "#EXTINF:4,", "seg_2.m4s"].join(
			"\n",
		),
		segmentDuration: 4,
	},
	{
		name: "fractional durations summed in segment order",
		playlist: ["#EXTINF:5.84,", "seg_1.m4s", "#EXTINF:0.123456789012345678,", "seg_0.m4s", "#EXTINF:6.006,", "seg_3.m4s"].join("\n"),
		segmentDuration: 4,
	},
	{
		name: "segment indices starting away from zero",
		playlist: ["#EXTINF:4,", "seg_42.m4s", "#EXTINF:4,", "seg_43.m4s", "#EXTINF:4,", "seg_45.m4s", "#EXT-X-ENDLIST"].join("\n"),
		segmentDuration: 4,
	},
	{
		name: "carriage returns that are not line endings",
		playlist: "#EXTINF:4,\rseg_0.m4s\r",
		segmentDuration: 4,
	},
];

beforeEach(() => {
	systemSettingsStore.clearRuntimeValues();
});

afterEach(() => {
	systemSettingsStore.clearRuntimeValues();
});

describe("HLS buffering", () => {
	const analysis = parseHlsBuffer(
		["#EXTM3U", "#EXTINF:6.000,", "seg_0.m4s", "#EXTINF:6.000,", "seg_1.m4s", "#EXTINF:5.000,", "seg_3.m4s", "#EXT-X-ENDLIST"].join("\n"),
		6,
	);

	it("reports completed segments and preserves gaps between buffered ranges", () => {
		expect(analysis.complete).toBeTrue();
		expect(analysis.bufferedSeconds).toBe(17);
		expect(analysis.bufferedUntil).toBe(23);
		expect(analysis.ranges).toEqual([
			{ startTime: 0, endTime: 12, startSegment: 0, endSegment: 1, segmentCount: 2 },
			{ startTime: 18, endTime: 23, startSegment: 3, endSegment: 3, segmentCount: 1 },
		]);
	});

	it("counts a position as buffered from a range's start up to, not including, its end", () => {
		expect(isPositionBuffered(analysis, 0)).toBeTrue();
		expect(isPositionBuffered(analysis, 12)).toBeFalse();
		expect(isPositionBuffered(analysis, 15)).toBeFalse();
		expect(isPositionBuffered(analysis, 18)).toBeTrue();
	});

	it("seeks to the start of the segment holding a buffered position and to nothing in a gap", () => {
		expect(getBufferedSeekStart(analysis, 10, 6)).toBe(6);
		expect(getBufferedSeekStart(analysis, 15, 6)).toBeNull();
	});

	it("reports buffer progress to two decimal places", () => {
		expect(calculateBufferProgress(1, 3)).toBe(33.33);
		expect(calculateBufferProgress(2, 3)).toBe(66.67);
	});

	it.each(equalityCases)("reproduces the split-based analysis for $name", ({ playlist, segmentDuration }) => {
		expect(parseHlsBuffer(playlist, segmentDuration)).toEqual(referenceHlsBufferAnalysis(playlist, segmentDuration));
	});

	it("rewrites segment URIs while parsing the playlist in one scan", () => {
		const { analysis, rewritten } = parseHlsBufferWithRewrite("#EXTINF:4,\nseg_0.m4s\n", 4, 3);

		expect(rewritten).toBe("#EXTINF:4,\nseg_0.m4s?g=3\n");
		expect(analysis.segments.map((segment) => segment.index)).toEqual([0]);
	});

	it("leaves a playlist with a unicode line separator to the legacy rewrite", () => {
		const { analysis, rewritten } = parseHlsBufferWithRewrite("#EXTINF:4,\nseg_0.m4s\u2028seg_1.m4s\n", 4, 3);

		expect(rewritten).toBeNull();
		expect(analysis.segments).toEqual([]);
	});
});
