import { describe, expect, test } from "bun:test";

import type { FFProbeChapter } from "@/integrations/ffprobe/ffprobe.types";

import { mapChaptersToRows, MAX_MEDIA_CHAPTERS } from "./chapters-to-rows.utils";

function chapter(startTime: string, endTime: string, title?: string): FFProbeChapter {
	return {
		start_time: startTime,
		end_time: endTime,
		...(title === undefined ? {} : { tags: { title } }),
	};
}

function timeAt(seconds: number): string {
	return `00:${String(Math.floor(seconds / 60)).padStart(2, "0")}:${String(seconds % 60).padStart(2, "0")}.000`;
}

describe("mapChaptersToRows", () => {
	test("turns literal ffprobe chapters into indexed chapter rows", () => {
		const rows = mapChaptersToRows([
			chapter("00:00:00.000", "00:01:30.000", "Cold open"),
			chapter("00:01:30.000", "00:40:00.000", "Main feature"),
			chapter("00:40:00.000", "00:42:00.000"),
			chapter("00:42:00.000", "00:43:00.000", "   "),
		]);

		expect(rows).toEqual([
			{ title: "Cold open", startSeconds: 0, endSeconds: 90, index: 0 },
			{ title: "Main feature", startSeconds: 90, endSeconds: 2400, index: 1 },
			{ title: null, startSeconds: 2400, endSeconds: 2520, index: 2 },
			{ title: null, startSeconds: 2520, endSeconds: 2580, index: 3 },
		]);
	});

	test("orders chapters by start time before assigning indices", () => {
		const rows = mapChaptersToRows([
			chapter("00:10:00.000", "00:11:00.000", "Later"),
			chapter("00:00:00.000", "00:01:00.000", "Earlier"),
			chapter("00:05:00.000", "00:06:00.000", "Middle"),
		]);

		expect(rows.map((row) => [row.title, row.index])).toEqual([
			["Earlier", 0],
			["Middle", 1],
			["Later", 2],
		]);
	});

	test("drops malformed and inverted chapters", () => {
		const rows = mapChaptersToRows([
			chapter("not-a-time", "00:01:00.000", "Bad start"),
			chapter("00:00:00.000", "not-a-time", "Bad end"),
			chapter("00:01:00.000", "00:00:30.000", "Inverted"),
			chapter("00:00:-10.000", "00:00:20.000", "Negative"),
			chapter("00:02:00.000", "00:03:00.000", "Valid"),
		]);

		expect(rows).toEqual([{ title: "Valid", startSeconds: 120, endSeconds: 180, index: 0 }]);
	});

	test("keeps the first 500 chapters by start time", () => {
		const chapters = Array.from({ length: MAX_MEDIA_CHAPTERS + 2 }, (_, seconds) =>
			chapter(timeAt(seconds), timeAt(seconds + 1), `Chapter ${seconds}`),
		).toReversed();

		const rows = mapChaptersToRows(chapters);

		expect(rows).toHaveLength(500);
		expect(rows[0]).toMatchObject({ title: "Chapter 0", startSeconds: 0, index: 0 });
		expect(rows.at(-1)).toMatchObject({ title: "Chapter 499", startSeconds: 499, index: 499 });
	});
});
