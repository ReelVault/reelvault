import { afterEach, expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { HistoryExportRow } from "@/repositories/users/watched-history/history-export.reader";

import { clearPolicyState, insertPolicyProfiles } from "../../../../tests/helpers/kids-policy.fixture";
import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { stubMethod } from "../../../../tests/helpers/method-stub.helper";
import { insertWatchedHistory } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { createExportStream, historyExportService } from "./history-export.service";

const db = useTestDatabase();

afterEach(clearPolicyState);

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

test("writes a batch of rows per chunk instead of buffering the whole export", async () => {
	const movieLine = '"Heat, ""The Movie""",movie,1995,,,2026-01-02T03:04:05.000Z,120,6000,true,history\n';
	let pulled = 0;
	let release = (): void => undefined;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const rows = (async function* () {
		for (let index = 0; index < 51; index++) {
			if (pulled === 50) await gate;
			pulled += 1;
			yield MOVIE;
		}
	})();
	const reader = createExportStream(rows, "csv").getReader();
	const decoder = new TextDecoder();

	const header = await reader.read();
	expect(decoder.decode(header.value)).toBe(`${HEADER}\n`);

	const firstBatch = await reader.read();
	expect(decoder.decode(firstBatch.value)).toBe(movieLine.repeat(50));
	expect(pulled).toBe(50);

	release();
	const secondBatch = await reader.read();
	expect(decoder.decode(secondBatch.value)).toBe(movieLine);
	expect(pulled).toBe(51);
	await reader.cancel();
});

test("stops pulling rows when the request is aborted", async () => {
	const controller = new AbortController();
	const reader = createExportStream(streamOf(MOVIE), "csv", controller.signal).getReader();
	controller.abort();

	await expect(reader.read()).rejects.toMatchObject({ name: "CancellationError" });
});

test("logs a history read failure while erroring the stream instead of ending quietly", async () => {
	const errors = stubMethod(historyExportService.logger, "error", () => undefined);
	const rows = (async function* () {
		await Promise.resolve();
		yield MOVIE;
		throw new Error("db read failed");
	})();
	try {
		const reader = createExportStream(rows, "csv").getReader();
		const header = await reader.read();
		expect(new TextDecoder().decode(header.value)).toBe(`${HEADER}\n`);
		await expect(reader.read()).rejects.toMatchObject({ category: "internal", code: "history.export.failed" });
		expect(errors.calls).toHaveLength(1);
		expect(errors.calls[0]?.[0]).toBe("History export stream failed");
		expect(errors.calls[0]?.[2]).toEqual({ format: "csv" });
	} finally {
		errors.restore();
	}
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

async function exportedTitles(profileId: string): Promise<string[]> {
	const { body } = await historyExportService.createExport({ profileId });
	const csv = await new Response(body).text();

	return csv
		.trim()
		.split("\n")
		.slice(1)
		.map((line) => line.slice(0, line.indexOf(",")));
}

test("leaves a title above the profile's ceiling out of its export", async () => {
	const client = db.client();
	await insertPolicyProfiles(client);
	const allowedFile = await insertMovieMediaFile(client, "/media/allowed.mkv", "movie-g");
	const blockedFile = await insertMovieMediaFile(client, "/media/blocked.mkv", "movie-r");
	await client.update(schema.metadata).set({ contentRating: "G" }).where(eq(schema.metadata.id, "movie-g"));
	await client.update(schema.metadata).set({ contentRating: "R" }).where(eq(schema.metadata.id, "movie-r"));

	for (const profileId of ["profile-kids", "profile-adult"]) {
		await insertWatchedHistory(client, [
			{
				id: `${profileId}-allowed`,
				mediaFileId: allowedFile,
				profileId,
				durationWatched: 600,
				isFullWatch: false,
				watchedAt: new Date("2026-01-02T00:00:00Z"),
				createdAt: new Date(),
				updatedAt: new Date(),
			},
			{
				id: `${profileId}-blocked`,
				mediaFileId: blockedFile,
				profileId,
				durationWatched: 600,
				isFullWatch: false,
				watchedAt: new Date("2026-01-03T00:00:00Z"),
				createdAt: new Date(),
				updatedAt: new Date(),
			},
		]);
		// A stopped play of the blocked title reaches the export through the events arm.
		await client.insert(schema.playbackEvents).values({
			id: `${profileId}-blocked-event`,
			profileId,
			mediaFileId: blockedFile,
			metadataId: "movie-r",
			sessionId: `${profileId}-blocked-session`,
			eventKind: "stop",
			position: 300,
			duration: 1200,
			createdAt: new Date("2026-01-04T00:00:00Z"),
		});
	}

	const kids = await historyExportService.createExport({ profileId: "profile-kids" });

	expect(await new Response(kids.body).text()).toBe(`${HEADER}\nmovie-g,movie,2020,,,2026-01-02T00:00:00.000Z,600,,false,history\n`);
	expect((await exportedTitles("profile-adult")).toSorted()).toEqual(["movie-g", "movie-r", "movie-r"]);
});
