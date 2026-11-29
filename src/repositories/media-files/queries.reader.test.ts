import { beforeEach, describe, expect, spyOn, test } from "bun:test";
import { asc, eq, inArray } from "drizzle-orm";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { insertMovieMediaFile } from "../../../tests/helpers/media.fixture";
import type { TestClient } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { findMany } from "./queries.reader";

const db = useTestDatabase();

function first<T>(rows: T[]): T {
	const row = rows[0];
	if (!row) throw new Error("Expected the insert to return a row");

	return row;
}

async function seedFiles(client: TestClient, count: number, audioPerFile: number, subtitlePerFile: number) {
	const ids = [await insertMovieMediaFile(client, "/media/count-0.mkv", "count-meta-0")];
	const [base] = await client
		.select()
		.from(schema.mediaFiles)
		.where(eq(schema.mediaFiles.id, ids[0] ?? ""));
	if (!base) throw new Error("The fixture did not insert a media file");

	for (let index = 1; index < count; index++) {
		const [row] = await client
			.insert(schema.mediaFiles)
			.values({
				libraryId: base.libraryId,
				metadataId: base.metadataId,
				movieId: base.movieId,
				filePath: `/media/count-${index}.mkv`,
				fileName: `count-${index}.mkv`,
			})
			.returning({ id: schema.mediaFiles.id });
		if (!row) throw new Error("The fixture did not insert a media file");
		ids.push(row.id);
	}

	await client.insert(schema.mediaFileAudioStreams).values(
		ids.flatMap((mediaFileId) =>
			Array.from({ length: audioPerFile }, (_, index) => ({
				mediaFileId,
				index,
				codecName: "aac",
				channels: 2,
			})),
		),
	);
	await client.insert(schema.subtitles).values(
		ids.flatMap((mediaFileId) =>
			Array.from({ length: subtitlePerFile }, (_, index) => ({
				mediaFileId,
				language: ["en", "de", "fr"][index] ?? "en",
				format: "srt",
				type: "embedded" as const,
				streamIndex: index,
			})),
		),
	);

	return ids.toSorted();
}

describe("projected stream counts", () => {
	let statements: string[] = [];

	beforeEach(() => {
		statements = [];
		const sqlite = db.sqlite();
		const query = sqlite.query.bind(sqlite);
		spyOn(sqlite, "query").mockImplementation((sql: string) => {
			statements.push(sql);

			return query(sql);
		});
	});

	test("reports the real number of audio and subtitle rows per file, including zeros", async () => {
		const client = db.client();
		const [empty, audioOnly, both] = await seedCountsFixture(client);

		const rows = await findMany<"id,audioStreamCount,subtitleCount">({
			fields: parseFields<"id,audioStreamCount,subtitleCount">({ fields: "id,audioStreamCount,subtitleCount" }),
			where: inArray(schema.mediaFiles.id, [empty, audioOnly, both]),
			orderBy: asc(schema.mediaFiles.id),
		});

		expect(rows).toEqual([
			{ id: empty, audioStreamCount: 0, subtitleCount: 0 },
			{ id: audioOnly, audioStreamCount: 2, subtitleCount: 0 },
			{ id: both, audioStreamCount: 2, subtitleCount: 3 },
		]);
	});

	test("counts alone never read the stream rows", async () => {
		const client = db.client();
		const ids = await seedFiles(client, 1, 1, 1);
		statements = [];

		const rows = await findMany<"id,audioStreamCount,subtitleCount">({
			fields: parseFields<"id,audioStreamCount,subtitleCount">({ fields: "id,audioStreamCount,subtitleCount" }),
			where: inArray(schema.mediaFiles.id, ids),
		});

		expect(rows).toEqual([{ id: first(ids), audioStreamCount: 1, subtitleCount: 1 }]);
		expect(statements).toHaveLength(4);
		const audioStatements = statements.filter((statement) => statement.includes('"media_file_audio_streams"'));
		const subtitleStatements = statements.filter((statement) => statement.includes('"subtitles"'));
		expect(audioStatements).toHaveLength(1);
		expect(subtitleStatements).toHaveLength(1);
		expect(audioStatements[0]).toContain("count(*)");
		expect(subtitleStatements[0]).toContain("count(*)");
		expect(audioStatements[0]).not.toContain("codec_name");
		expect(subtitleStatements[0]).not.toContain("file_path");
	});

	test("default and stream-array projections keep their original shape", async () => {
		const client = db.client();
		const ids = await seedFiles(client, 1, 1, 1);

		const defaultRows = await findMany({ where: inArray(schema.mediaFiles.id, ids) });
		const defaultRow = defaultRows[0];
		if (!defaultRow) throw new Error("Expected the default read to return the file");
		expect(defaultRow.audioStreams).toHaveLength(1);
		expect(defaultRow.subtitles).toHaveLength(1);
		expect("audioStreamCount" in defaultRow).toBe(false);
		expect("subtitleCount" in defaultRow).toBe(false);

		const projectedRows = await findMany<"id,fileName,audioStreams,subtitles">({
			fields: parseFields<"id,fileName,audioStreams,subtitles">({ fields: "id,fileName,audioStreams,subtitles" }),
			where: inArray(schema.mediaFiles.id, ids),
		});
		const projectedRow = projectedRows[0];
		if (!projectedRow) throw new Error("Expected the projected read to return the file");
		expect(Object.keys(projectedRow).toSorted()).toEqual(["audioStreams", "fileName", "id", "subtitles"]);
		expect(projectedRow.audioStreams[0]).toMatchObject({ mediaFileId: ids[0], codecName: "aac" });
	});

	test("returns counts for 100 files with two audio and three subtitle rows without hydrating arrays", async () => {
		const client = db.client();
		const ids = await seedFiles(client, 100, 2, 3);

		const rows = await findMany<"id,audioStreamCount,subtitleCount">({
			fields: parseFields<"id,audioStreamCount,subtitleCount">({ fields: "id,audioStreamCount,subtitleCount" }),
			where: inArray(schema.mediaFiles.id, ids),
			orderBy: asc(schema.mediaFiles.id),
		});

		expect(rows).toHaveLength(100);
		expect(rows[0]).toEqual({ id: first(ids), audioStreamCount: 2, subtitleCount: 3 });
		expect(rows[99]).toEqual({ id: first(ids.slice(-1)), audioStreamCount: 2, subtitleCount: 3 });
		for (const row of rows) {
			expect(Object.keys(row).toSorted()).toEqual(["audioStreamCount", "id", "subtitleCount"]);
		}
	});
});

async function seedCountsFixture(client: TestClient) {
	const empty = await insertMovieMediaFile(client, "/media/empty.mkv", "count-empty");
	const audioOnly = await insertMovieMediaFile(client, "/media/audio.mkv", "count-audio");
	const both = await insertMovieMediaFile(client, "/media/both.mkv", "count-both");
	const [base] = await client.select().from(schema.mediaFiles).where(eq(schema.mediaFiles.id, empty));
	if (!base) throw new Error("The fixture did not insert a media file");

	await client.insert(schema.mediaFileAudioStreams).values([
		{ mediaFileId: audioOnly, index: 0, codecName: "aac", channels: 2 },
		{ mediaFileId: audioOnly, index: 1, codecName: "aac", channels: 6 },
		{ mediaFileId: both, index: 0, codecName: "aac", channels: 2 },
		{ mediaFileId: both, index: 1, codecName: "ac3", channels: 6 },
	]);
	await client.insert(schema.subtitles).values([
		{ mediaFileId: both, language: "en", format: "srt", type: "embedded", streamIndex: 0 },
		{ mediaFileId: both, language: "de", format: "srt", type: "embedded", streamIndex: 1 },
		{ mediaFileId: both, language: "fr", format: "srt", type: "embedded", streamIndex: 2 },
	]);

	return [empty, audioOnly, both] as const;
}
