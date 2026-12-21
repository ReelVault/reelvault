import { beforeEach, describe, expect, spyOn, test } from "bun:test";

import { asc, eq, inArray } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { unitOfWorkRepository } from "@/repositories/shared/unit-of-work.repository";

import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import type { TestClient } from "../../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { findMediaFileActionCounts, findMediaFileActionCountsByMetadataIds } from "./action-counts.reader";
import { findIdentitiesWithLibraryByIds } from "./identities.reader";
import { mediaRepository } from "./media-files.repository";
import { findFirstFilePathByMetadataId, findPathsAndLibrariesByMetadataId } from "./metadata-paths.reader";
import {
	findByPrimaryId,
	findDownloadSourceById,
	findExistingIds,
	findIdByFilePath,
	findIdentityWithLibrary,
	findMany,
} from "./queries.reader";
import { findStatsByLibraryIdPathPage } from "./stats.reader";

const db = useTestDatabase();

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

describe("findPathsAndLibrariesByMetadataId", () => {
	test("returns only the path and library of every file of the title in one narrow statement", async () => {
		const client = db.client();
		const firstId = await insertMovieMediaFile(client, "/media/proj-first.mkv", "proj-meta");
		const [base] = await client.select().from(schema.mediaFiles).where(eq(schema.mediaFiles.id, firstId));
		if (!base) throw new Error("The fixture did not insert a media file");
		await client.insert(schema.mediaFiles).values({
			libraryId: base.libraryId,
			metadataId: "proj-meta",
			movieId: base.movieId,
			filePath: "/media/proj-second.mkv",
			fileName: "proj-second.mkv",
		});
		statements = [];

		const rows = await findPathsAndLibrariesByMetadataId("proj-meta");

		expect(rows).toEqual([
			{ filePath: "/media/proj-first.mkv", libraryId: base.libraryId },
			{ filePath: "/media/proj-second.mkv", libraryId: base.libraryId },
		]);
		expect(statements).toHaveLength(1);
		expect(statements[0]).toContain("file_path");
		expect(statements[0]).toContain("library_id");
		expect(statements[0]).not.toContain("format_name");
		expect(statements[0]).not.toContain("file_name");
	});

	test("returns an empty list for a title without files", async () => {
		expect(await findPathsAndLibrariesByMetadataId("proj-empty-meta")).toEqual([]);
	});
});

describe("findFirstFilePathByMetadataId", () => {
	test("returns the first inserted file's path for a title with many files", async () => {
		const client = db.client();
		const firstId = await insertMovieMediaFile(client, "/media/first-file.mkv", "first-meta");
		const [base] = await client.select().from(schema.mediaFiles).where(eq(schema.mediaFiles.id, firstId));
		if (!base) throw new Error("The fixture did not insert a media file");
		await client.insert(schema.mediaFiles).values({
			libraryId: base.libraryId,
			metadataId: "first-meta",
			movieId: base.movieId,
			filePath: "/aaa/second-file.mkv",
			fileName: "second-file.mkv",
		});

		expect(await findFirstFilePathByMetadataId("first-meta")).toBe("/media/first-file.mkv");
	});

	test("returns undefined for a title without files", async () => {
		expect(await findFirstFilePathByMetadataId("first-empty-meta")).toBeUndefined();
	});

	test("skips an empty path and returns the next file's path", async () => {
		const client = db.client();
		const firstId = await insertMovieMediaFile(client, "", "first-empty-path-meta");
		const [base] = await client.select().from(schema.mediaFiles).where(eq(schema.mediaFiles.id, firstId));
		if (!base) throw new Error("The fixture did not insert a media file");
		await client.insert(schema.mediaFiles).values({
			libraryId: base.libraryId,
			metadataId: "first-empty-path-meta",
			movieId: base.movieId,
			filePath: "/media/real-file.mkv",
			fileName: "real-file.mkv",
		});

		expect(await findFirstFilePathByMetadataId("first-empty-path-meta")).toBe("/media/real-file.mkv");
	});
});

describe("findIdByFilePath", () => {
	test("returns the stored id for a path that exists and undefined for one that does not", async () => {
		const client = db.client();
		const id = await insertMovieMediaFile(client, "/media/probe.mkv", "probe-meta-1");

		expect(await findIdByFilePath("/media/probe.mkv")).toEqual({ id });
		expect(await findIdByFilePath("/media/missing.mkv")).toBeUndefined();
	});

	test("reads one narrow statement for an existing path", async () => {
		const client = db.client();
		const id = await insertMovieMediaFile(client, "/media/probe-narrow.mkv", "probe-meta-2");
		statements = [];

		const row = await findIdByFilePath("/media/probe-narrow.mkv");

		expect(row).toEqual({ id });
		expect(statements).toHaveLength(1);
		expect(statements[0]).toContain('"media_files"');
		expect(statements[0]).not.toContain("libraries");
	});
});

describe("findIdentityWithLibrary", () => {
	test("returns the stored id and metadata id in one statement", async () => {
		const client = db.client();
		const id = await insertMovieMediaFile(client, "/media/identity.mkv", "identity-meta-1");
		statements = [];

		const row = await findIdentityWithLibrary(id);

		expect(row).toEqual({ id, metadataId: "identity-meta-1" });
		expect(statements).toHaveLength(1);
		expect(statements[0]).toContain('"libraries"');
		expect(statements[0]).not.toContain('"media_files"."file_path"');
	});

	test("returns undefined for a media file id that does not exist", async () => {
		expect(await findIdentityWithLibrary("mf-missing")).toBeUndefined();
	});
});

describe("findIdentitiesWithLibraryByIds", () => {
	test("returns the stored identities of the existing files in one statement and omits the missing id", async () => {
		const client = db.client();
		const first = await insertMovieMediaFile(client, "/media/batch-identity-1.mkv", "batch-identity-meta-1");
		const second = await insertMovieMediaFile(client, "/media/batch-identity-2.mkv", "batch-identity-meta-2");
		statements = [];

		const rows = await findIdentitiesWithLibraryByIds([second, "mf-missing", first]);

		const expected = [
			{ id: first, metadataId: "batch-identity-meta-1" },
			{ id: second, metadataId: "batch-identity-meta-2" },
		].toSorted((a, b) => a.id.localeCompare(b.id));

		expect(rows.toSorted((a, b) => a.id.localeCompare(b.id))).toEqual(expected);
		expect(statements).toHaveLength(1);
		expect(statements[0]).toContain('"libraries"');
	});
});

describe("findDownloadSourceById", () => {
	test("returns the flat source fields in one statement", async () => {
		const client = db.client();
		const id = await insertMovieMediaFile(client, "/media/source.mkv", "source-meta-1");
		await client
			.update(schema.mediaFiles)
			.set({ duration: 7540, size: 123_456_789, sourceMtimeMs: 1_700_000_000_000 })
			.where(eq(schema.mediaFiles.id, id));
		statements = [];

		const row = await findDownloadSourceById(id);

		expect(row).toEqual({
			id,
			metadataId: "source-meta-1",
			episodeId: null,
			filePath: "/media/source.mkv",
			duration: 7540,
			fileName: "source.mkv",
			size: 123_456_789,
			sourceMtimeMs: 1_700_000_000_000,
		});
		expect(statements).toHaveLength(1);
		expect(statements[0]).toContain('"libraries"');
		expect(statements[0]).not.toContain("format_name");
		expect(statements[0]).not.toContain("media_file_video_streams");
	});

	test("returns undefined for a media file id that does not exist", async () => {
		expect(await findDownloadSourceById("mf-missing")).toBeUndefined();
	});
});

describe("findMediaFileActionCounts", () => {
	test("counts all of a title's files and only its enabled ones in one aggregate statement", async () => {
		const client = db.client();
		await insertMovieMediaFile(client, "/media/counts-0.mkv", "counts-meta");
		const [base] = await client.select().from(schema.mediaFiles).where(eq(schema.mediaFiles.metadataId, "counts-meta"));
		if (!base) throw new Error("The fixture did not insert a media file");
		await client.insert(schema.mediaFiles).values([
			{
				libraryId: base.libraryId,
				metadataId: "counts-meta",
				movieId: base.movieId,
				filePath: "/media/counts-1.mkv",
				fileName: "counts-1.mkv",
				isEnabled: false,
			},
			{
				libraryId: base.libraryId,
				metadataId: "counts-meta",
				movieId: base.movieId,
				filePath: "/media/counts-2.mkv",
				fileName: "counts-2.mkv",
				isEnabled: false,
			},
			{
				libraryId: base.libraryId,
				metadataId: "counts-meta",
				movieId: base.movieId,
				filePath: "/media/counts-3.mkv",
				fileName: "counts-3.mkv",
				isEnabled: true,
			},
		]);
		statements = [];

		const counts = await findMediaFileActionCounts("counts-meta");

		expect(counts).toEqual({ fileCount: 4, enabledCount: 2 });
		expect(statements).toHaveLength(1);
		expect(statements[0]).toContain("count(*)");
		expect(statements[0]).not.toContain("libraries");
	});

	test("counts zero for a title whose files are gone", async () => {
		const client = db.client();
		const id = await insertMovieMediaFile(client, "/media/counts-gone.mkv", "counts-gone-meta");
		await client.delete(schema.mediaFiles).where(eq(schema.mediaFiles.id, id));

		expect(await findMediaFileActionCounts("counts-gone-meta")).toEqual({ fileCount: 0, enabledCount: 0 });
	});
});

describe("findMediaFileActionCountsByMetadataIds", () => {
	test("counts each requested title in one grouped statement and leaves a title without files out of the map", async () => {
		const client = db.client();
		await insertMovieMediaFile(client, "/media/counts-group-a-0.mkv", "counts-group-a");
		const [base] = await client.select().from(schema.mediaFiles).where(eq(schema.mediaFiles.metadataId, "counts-group-a"));
		if (!base) throw new Error("The fixture did not insert a media file");
		await client.insert(schema.mediaFiles).values([
			{
				libraryId: base.libraryId,
				metadataId: "counts-group-a",
				movieId: base.movieId,
				filePath: "/media/counts-group-a-1.mkv",
				fileName: "counts-group-a-1.mkv",
				isEnabled: false,
			},
			{
				libraryId: base.libraryId,
				metadataId: "counts-group-a",
				movieId: base.movieId,
				filePath: "/media/counts-group-a-2.mkv",
				fileName: "counts-group-a-2.mkv",
				isEnabled: true,
			},
			{
				libraryId: base.libraryId,
				metadataId: "counts-group-a",
				movieId: base.movieId,
				filePath: "/media/counts-group-a-3.mkv",
				fileName: "counts-group-a-3.mkv",
				isEnabled: false,
			},
		]);
		await insertMovieMediaFile(client, "/media/counts-group-b-0.mkv", "counts-group-b");
		const [baseB] = await client.select().from(schema.mediaFiles).where(eq(schema.mediaFiles.metadataId, "counts-group-b"));
		if (!baseB) throw new Error("The fixture did not insert a media file");
		await client.insert(schema.mediaFiles).values({
			libraryId: baseB.libraryId,
			metadataId: "counts-group-b",
			movieId: baseB.movieId,
			filePath: "/media/counts-group-b-1.mkv",
			fileName: "counts-group-b-1.mkv",
			isEnabled: false,
		});
		statements = [];

		const counts = await findMediaFileActionCountsByMetadataIds(["counts-group-a", "counts-group-missing", "counts-group-b"]);

		expect(counts.get("counts-group-a")).toEqual({ fileCount: 4, enabledCount: 2 });
		expect(counts.get("counts-group-b")).toEqual({ fileCount: 2, enabledCount: 1 });
		expect([...counts.keys()].toSorted()).toEqual(["counts-group-a", "counts-group-b"]);
		expect(statements).toHaveLength(1);
		expect(statements[0]).toContain("group by");
		expect(statements[0]).toContain("count(*)");
	});

	test("returns an empty map without running a statement for an empty title list", async () => {
		statements = [];

		const counts = await findMediaFileActionCountsByMetadataIds([]);

		expect(counts.size).toBe(0);
		expect(statements).toHaveLength(0);
	});

	test("runs one chunked statement per chunk for a title list longer than one chunk", async () => {
		statements = [];

		const counts = await findMediaFileActionCountsByMetadataIds(Array.from({ length: 2001 }, (_, index) => `counts-chunk-absent-${index}`));

		expect(counts.size).toBe(0);
		expect(statements).toHaveLength(2);
	});
});

describe("narrow reads of a file whose library is gone", () => {
	test("read as absent from both narrow reads", async () => {
		const client = db.client();
		const id = await insertMovieMediaFile(client, "/media/orphan.mkv", "orphan-meta-1");
		db.sqlite().run("PRAGMA foreign_keys = OFF");
		try {
			await client.update(schema.mediaFiles).set({ libraryId: "library-gone" }).where(eq(schema.mediaFiles.id, id));
		} finally {
			db.sqlite().run("PRAGMA foreign_keys = ON");
		}

		expect(await findIdentityWithLibrary(id)).toBeUndefined();
		expect(await findDownloadSourceById(id)).toBeUndefined();
		expect(await findIdentitiesWithLibraryByIds([id])).toEqual([]);
	});
});

describe("findStatsByLibraryIdPathPage", () => {
	test("returns only the library rows between the path bounds, in path order", async () => {
		const client = db.client();
		const inRootA = await insertMovieMediaFile(client, "/tv/a.mkv", "range-a");
		const inRootB = await insertMovieMediaFile(client, "/tv/sub/b.mkv", "range-b");
		await insertMovieMediaFile(client, "/tv", "range-root");
		await insertMovieMediaFile(client, "/tv2/c.mkv", "range-sibling");
		await insertMovieMediaFile(client, "/tv0.mkv", "range-zero");
		await insertMovieMediaFile(client, "/other/d.mkv", "range-other");
		const otherLibrary = first(
			await client.insert(schema.libraries).values({ name: "Range other", type: "movies" }).returning({ id: schema.libraries.id }),
		);
		await client
			.insert(schema.metadata)
			.values({ id: "range-other-meta", stableKey: "range-other-meta", title: "Other", type: "movie", releaseDate: "2020-01-01" });
		const otherMovie = first(
			await client
				.insert(schema.movies)
				.values({ stableKey: "range-other-meta", metadataId: "range-other-meta" })
				.returning({ id: schema.movies.id }),
		);
		await client.insert(schema.mediaFiles).values({
			libraryId: otherLibrary.id,
			metadataId: "range-other-meta",
			movieId: otherMovie.id,
			filePath: "/tv/other-lib.mkv",
			fileName: "other-lib.mkv",
		});
		const [base] = await client
			.select({ libraryId: schema.mediaFiles.libraryId })
			.from(schema.mediaFiles)
			.where(eq(schema.mediaFiles.id, inRootA));
		if (!base) throw new Error("The fixture did not insert a media file");

		const rows = await findStatsByLibraryIdPathPage({ libraryId: base.libraryId, lowerBound: "/tv/", upperBound: "/tv0", limit: 5000 });

		expect(rows.map((row) => row.filePath)).toEqual(["/tv/a.mkv", "/tv/sub/b.mkv"]);
		expect(rows.map((row) => row.id)).toEqual([inRootA, inRootB]);
	});

	test("pages rows sharing one path without skipping any at a page boundary", async () => {
		const client = db.client();
		const library = first(
			await client.insert(schema.libraries).values({ name: "Range shows", type: "tv_shows" }).returning({ id: schema.libraries.id }),
		);
		await client
			.insert(schema.metadata)
			.values({ id: "range-show", stableKey: "range-show", title: "Show", type: "tv_show", releaseDate: "2020-01-01" });
		const season = first(
			await client
				.insert(schema.seasons)
				.values({ stableKey: "range-show-s1", metadataId: "range-show", seasonNumber: 1 })
				.returning({ id: schema.seasons.id }),
		);
		const duplicateIds: string[] = [];
		for (const episodeNumber of [1, 2, 3]) {
			const episode = first(
				await client
					.insert(schema.episodes)
					.values({ stableKey: `range-show-s1e${episodeNumber}`, seasonId: season.id, episodeNumber })
					.returning({ id: schema.episodes.id }),
			);
			const [row] = await client
				.insert(schema.mediaFiles)
				.values({
					libraryId: library.id,
					metadataId: "range-show",
					episodeId: episode.id,
					filePath: "/tv/range.mkv",
					fileName: "range.mkv",
				})
				.returning({ id: schema.mediaFiles.id });
			if (!row) throw new Error("The fixture did not insert a media file");
			duplicateIds.push(row.id);
		}
		const tail = first(
			await client
				.insert(schema.episodes)
				.values({ stableKey: "range-show-s1e4", seasonId: season.id, episodeNumber: 4 })
				.returning({ id: schema.episodes.id }),
		);
		const [tailRow] = await client
			.insert(schema.mediaFiles)
			.values({ libraryId: library.id, metadataId: "range-show", episodeId: tail.id, filePath: "/tv/z.mkv", fileName: "z.mkv" })
			.returning({ id: schema.mediaFiles.id });
		if (!tailRow) throw new Error("The fixture did not insert a media file");

		const sortedDuplicateIds = duplicateIds.toSorted();
		const firstPage = await findStatsByLibraryIdPathPage({ libraryId: library.id, lowerBound: "/tv/", upperBound: "/tv0", limit: 2 });
		const lastOnFirstPage = firstPage[1];
		if (!lastOnFirstPage) throw new Error("Expected a full first page");
		const secondPage = await findStatsByLibraryIdPathPage({
			libraryId: library.id,
			lowerBound: "/tv/",
			upperBound: "/tv0",
			afterFilePath: lastOnFirstPage.filePath,
			afterId: lastOnFirstPage.id,
			limit: 2,
		});

		const [firstDuplicateId, secondDuplicateId, thirdDuplicateId] = sortedDuplicateIds;
		if (!(firstDuplicateId && secondDuplicateId && thirdDuplicateId)) throw new Error("Expected three duplicate-path rows");

		expect(firstPage.map((row) => row.id)).toEqual([firstDuplicateId, secondDuplicateId]);
		expect(secondPage.map((row) => row.id)).toEqual([thirdDuplicateId, tailRow.id]);
		expect(secondPage.map((row) => row.filePath)).toEqual(["/tv/range.mkv", "/tv/z.mkv"]);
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

function statementsFor(table: string): string[] {
	return statements.filter((statement) => statement.includes(table));
}

async function seedGateFiles(client: TestClient) {
	const ids = await seedFiles(client, 2, 1, 1);
	await client.insert(schema.mediaFileVideoStreams).values([
		{ mediaFileId: ids[0] ?? "", index: 0, codecName: "h264", width: 1920, height: 1080 },
		{ mediaFileId: ids[1] ?? "", index: 0, codecName: "h264", width: 1920, height: 1080 },
	]);
	const [base] = await client
		.select({ libraryId: schema.mediaFiles.libraryId })
		.from(schema.mediaFiles)
		.where(eq(schema.mediaFiles.id, ids[0] ?? ""));
	if (!base) throw new Error("The fixture did not insert a media file");

	return { ids, libraryId: base.libraryId };
}

describe("stream gate on media file reads", () => {
	test("a gated page reads no stream rows and keeps its library anchor", async () => {
		const { libraryId } = await seedGateFiles(db.client());
		statements = [];

		const page = await mediaRepository.findPage({ limit: 10, sortBy: "fileName", sortOrder: "asc" }, { includeStreams: false });

		expect(page.total).toBe(2);
		expect(page.data).toHaveLength(2);
		expect(page.data[0]?.videoStreams).toEqual([]);
		expect(page.data[0]?.audioStreams).toEqual([]);
		expect(page.data[0]?.subtitles).toEqual([]);
		expect(page.data[0]?.library.id).toBe(libraryId);
		expect(statementsFor('"media_file_video_streams"')).toHaveLength(0);
		expect(statementsFor('"media_file_audio_streams"')).toHaveLength(0);
		expect(statementsFor('"subtitles"')).toHaveLength(0);
		expect(statementsFor('"libraries"')).toHaveLength(1);
	});

	test("a page with the stream gate on loads the stream rows", async () => {
		await seedGateFiles(db.client());
		statements = [];

		const page = await mediaRepository.findPage({ limit: 10, sortBy: "fileName", sortOrder: "asc" }, { includeStreams: true });

		expect(page.data[0]?.videoStreams[0]?.codecName).toBe("h264");
		expect(page.data[0]?.audioStreams[0]?.codecName).toBe("aac");
		expect(page.data[0]?.subtitles[0]?.language).toBe("en");
		expect(statementsFor('"media_file_video_streams"')).toHaveLength(1);
		expect(statementsFor('"media_file_audio_streams"')).toHaveLength(1);
		expect(statementsFor('"subtitles"')).toHaveLength(1);
	});

	test("a page without the stream gate keeps loading the stream rows by default", async () => {
		await seedGateFiles(db.client());
		statements = [];

		const page = await mediaRepository.findPage({ limit: 10, sortBy: "fileName", sortOrder: "asc" });

		expect(page.data[0]?.audioStreams[0]?.codecName).toBe("aac");
		expect(page.data[0]?.subtitles[0]?.language).toBe("en");
		expect(statementsFor('"media_file_audio_streams"')).toHaveLength(1);
		expect(statementsFor('"subtitles"')).toHaveLength(1);
	});

	test("fields naming an audio relation load only that relation with the gate off", async () => {
		await seedGateFiles(db.client());
		statements = [];

		const page = await mediaRepository.findPage<"id,fileName,audioStreams">(
			{ limit: 10, sortBy: "fileName", sortOrder: "asc", fields: "id,fileName,audioStreams" },
			{ includeStreams: false },
		);

		expect(Object.keys(page.data[0] ?? {}).toSorted()).toEqual(["audioStreams", "fileName", "id"]);
		expect(page.data[0]?.audioStreams[0]?.codecName).toBe("aac");
		expect(statementsFor('"media_file_audio_streams"')).toHaveLength(1);
		expect(statementsFor('"media_file_video_streams"')).toHaveLength(0);
		expect(statementsFor('"subtitles"')).toHaveLength(0);
	});

	test("stream counts still load with the gate off while the stream rows do not", async () => {
		const { ids } = await seedGateFiles(db.client());
		const [firstId, secondId] = ids;
		if (!(firstId && secondId)) throw new Error("The fixture did not insert two media files");
		statements = [];

		const page = await mediaRepository.findPage<"id,audioStreamCount,subtitleCount">(
			{ limit: 10, sortBy: "fileName", sortOrder: "asc", fields: "id,audioStreamCount,subtitleCount" },
			{ includeStreams: false },
		);

		expect(page.data).toEqual([
			{ id: firstId, audioStreamCount: 1, subtitleCount: 1 },
			{ id: secondId, audioStreamCount: 1, subtitleCount: 1 },
		]);
		const audioStatements = statementsFor('"media_file_audio_streams"');
		expect(audioStatements).toHaveLength(1);
		expect(audioStatements[0]).toContain("count(*)");
		expect(audioStatements[0]).not.toContain("codec_name");
		const subtitleStatements = statementsFor('"subtitles"');
		expect(subtitleStatements).toHaveLength(1);
		expect(subtitleStatements[0]).toContain("count(*)");
		expect(subtitleStatements[0]).not.toContain("file_path");
	});
});

describe("stream gate on single media file reads", () => {
	test("a gated single file read answers empty streams over the library in two statements", async () => {
		const { ids, libraryId } = await seedGateFiles(db.client());
		statements = [];

		const row = await findByPrimaryId({ primaryId: ids[0] ?? "", fields: parseFields({}), includeStreams: false });

		expect(row?.videoStreams).toEqual([]);
		expect(row?.audioStreams).toEqual([]);
		expect(row?.subtitles).toEqual([]);
		expect(row?.library.id).toBe(libraryId);
		expect(statements).toHaveLength(2);
		expect(statementsFor('"media_file_video_streams"')).toHaveLength(0);
		expect(statementsFor('"media_file_audio_streams"')).toHaveLength(0);
		expect(statementsFor('"subtitles"')).toHaveLength(0);
	});

	test("an ungated single file read keeps the one-statement relation bundle", async () => {
		const { ids } = await seedGateFiles(db.client());
		statements = [];

		const row = await findByPrimaryId({ primaryId: ids[0] ?? "", fields: parseFields({}) });

		expect(row?.videoStreams[0]?.codecName).toBe("h264");
		expect(row?.audioStreams[0]?.codecName).toBe("aac");
		expect(row?.subtitles[0]?.language).toBe("en");
		expect(statements).toHaveLength(1);
	});

	test("fields naming every stream relation keep the bundle with the gate off", async () => {
		const { ids } = await seedGateFiles(db.client());
		statements = [];

		const row = await findByPrimaryId({
			primaryId: ids[0] ?? "",
			fields: parseFields<"id,videoStreams,audioStreams,subtitles">({ fields: "id,videoStreams,audioStreams,subtitles" }),
			includeStreams: false,
		});

		expect(Object.keys(row ?? {}).toSorted()).toEqual(["audioStreams", "id", "subtitles", "videoStreams"]);
		expect(row?.audioStreams[0]?.codecName).toBe("aac");
		expect(statements).toHaveLength(1);
	});
});

test("page and single-row media reads carry only the public library fields", async () => {
	const client = db.client();
	const id = await insertMovieMediaFile(client, "/media/public-library.mkv", "public-library-meta");
	const [stored] = await client
		.select({ libraryId: schema.mediaFiles.libraryId })
		.from(schema.mediaFiles)
		.where(eq(schema.mediaFiles.id, id));
	if (!stored) throw new Error("The fixture did not insert a media file");
	const expectedLibrary = {
		id: stored.libraryId,
		name: "Movies",
		type: "movies" as const,
		createdAt: expect.any(String),
		updatedAt: expect.any(String),
	};

	const page = await mediaRepository.findPage({ limit: 10 }, { includeStreams: false });
	expect(page.data[0]?.library).toEqual(expectedLibrary);

	const row = await findByPrimaryId({ primaryId: id, fields: parseFields({}) });
	expect(row?.library).toEqual(expectedLibrary);
});

test("findExistingIds reads inside the caller's transaction", async () => {
	const id = await insertMovieMediaFile(db.client(), "/media/tx-visible.mkv", "tx-visible");
	const existing = await unitOfWorkRepository.run(
		async (tx) => {
			await mediaRepository.delete({ primaryId: id, tx });

			return await findExistingIds([id], tx);
		},
		{ immediate: true },
	);

	expect([...existing]).toEqual([]);
});

test("batched relations inside a transaction are awaited one after another, never through Promise.all", async () => {
	const ids = await seedFiles(db.client(), 2, 1, 1);
	const originalAll = Promise.all.bind(Promise);
	let allCalls = 0;
	Promise.all = ((values: Iterable<unknown>) => {
		allCalls++;

		return originalAll(values);
	}) as typeof Promise.all;

	try {
		const rows = await unitOfWorkRepository.run(async (tx) => {
			return await findMany({
				fields: parseFields({}),
				where: inArray(schema.mediaFiles.id, ids),
				orderBy: asc(schema.mediaFiles.id),
				tx,
			});
		});

		expect(rows).toHaveLength(2);
		expect(rows[0]?.audioStreams[0]?.codecName).toBe("aac");
		expect(rows[0]?.subtitles[0]?.language).toBe("en");
		expect(allCalls).toBe(0);

		const untracked = await findMany({
			fields: parseFields({}),
			where: inArray(schema.mediaFiles.id, ids),
			orderBy: asc(schema.mediaFiles.id),
		});

		expect(untracked).toHaveLength(2);
		expect(allCalls).toBe(1);
	} finally {
		Promise.all = originalAll;
	}
});
