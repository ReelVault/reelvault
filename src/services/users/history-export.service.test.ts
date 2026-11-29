import { expect, test } from "bun:test";
import type { HistoryExportRow } from "@/repositories/watched-history/history-export.reader";
import { createExportStream, historyExportService } from "./history-export.service";

const HEADER = "title,type,year,season,episode,watchedAt,position,duration,completed,source";

const MOVIE: HistoryExportRow = {
	title: 'Heat, "The Movie"',
	type: "movie",
	year: "1995",
	season: null,
	episode: null,
	watchedAt: "2026-01-02T03:04:05.000Z",
	position: 120,
	duration: 6000,
	completed: true,
	source: "history",
};

const EPISODE: HistoryExportRow = {
	title: "Show",
	type: "tv_show",
	year: "2020",
	season: 1,
	episode: 7,
	watchedAt: "2026-01-03T00:00:00.000Z",
	position: 300,
	duration: 1200,
	completed: false,
	source: "event",
};

function streamOf(...rows: HistoryExportRow[]): AsyncIterable<HistoryExportRow> {
	return (async function* () {
		for (const row of rows) {
			await Promise.resolve();
			yield row;
		}
	})();
}

test("writes a literal CSV header and RFC 4180 quoted cells", async () => {
	const body = await new Response(createExportStream(streamOf(MOVIE, EPISODE), "csv")).text();

	expect(body).toBe(
		`${HEADER}\n"Heat, ""The Movie""",movie,1995,,,2026-01-02T03:04:05.000Z,120,6000,true,history\nShow,tv_show,2020,1,7,2026-01-03T00:00:00.000Z,300,1200,false,event\n`,
	);
});

test("writes an array of export rows as JSON", async () => {
	const body = await new Response(createExportStream(streamOf(MOVIE, EPISODE), "json")).text();

	expect(JSON.parse(body)).toEqual([
		{
			title: 'Heat, "The Movie"',
			type: "movie",
			year: "1995",
			season: null,
			episode: null,
			watchedAt: "2026-01-02T03:04:05.000Z",
			position: 120,
			duration: 6000,
			completed: true,
			source: "history",
		},
		{
			title: "Show",
			type: "tv_show",
			year: "2020",
			season: 1,
			episode: 7,
			watchedAt: "2026-01-03T00:00:00.000Z",
			position: 300,
			duration: 1200,
			completed: false,
			source: "event",
		},
	]);
});

test("emits a valid empty body when the export has no rows", async () => {
	const csv = await new Response(createExportStream(streamOf(), "csv")).text();
	const json = await new Response(createExportStream(streamOf(), "json")).text();

	expect(csv).toBe(`${HEADER}\n`);
	expect(JSON.parse(json)).toEqual([]);
});

test("writes one row per chunk instead of buffering the whole export", async () => {
	let pulled = 0;
	let release = (): void => undefined;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const rows = (async function* () {
		pulled += 1;
		yield MOVIE;
		await gate;
		pulled += 1;
		yield EPISODE;
	})();
	const reader = createExportStream(rows, "csv").getReader();
	const decoder = new TextDecoder();

	const header = await reader.read();
	expect(decoder.decode(header.value)).toBe(`${HEADER}\n`);

	const firstRow = await reader.read();
	expect(decoder.decode(firstRow.value)).toBe('"Heat, ""The Movie""",movie,1995,,,2026-01-02T03:04:05.000Z,120,6000,true,history\n');
	expect(pulled).toBe(1);

	release();
	const secondRow = await reader.read();
	expect(decoder.decode(secondRow.value)).toBe("Show,tv_show,2020,1,7,2026-01-03T00:00:00.000Z,300,1200,false,event\n");
	expect(pulled).toBe(2);
	await reader.cancel();
});

test("stops pulling rows when the request is aborted", async () => {
	const controller = new AbortController();
	const reader = createExportStream(streamOf(MOVIE), "csv", controller.signal).getReader();
	controller.abort();

	await expect(reader.read()).rejects.toMatchObject({ name: "CancellationError" });
});

test("refuses an unsupported format with a stable code", async () => {
	await expect(historyExportService.createExport({ profileId: "profile-1", format: "xml" })).rejects.toMatchObject({
		category: "validation",
		code: "history.export.invalid_format",
	});
});

test("refuses an inverted date range with a stable code", async () => {
	await expect(historyExportService.createExport({ profileId: "profile-1", from: "2026-02-01", to: "2026-01-01" })).rejects.toMatchObject({
		category: "validation",
		code: "history.export.invalid_date_range",
	});
});
