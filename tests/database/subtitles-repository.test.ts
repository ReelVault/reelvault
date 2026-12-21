import { beforeEach, describe, expect, test } from "bun:test";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { subtitlesRepository } from "@/repositories/subtitles/subtitles.repository";

import { insertMovieMediaFile } from "../helpers/media.fixture";
import { useTestDatabase } from "../helpers/test-database.helper";

const db = useTestDatabase();

type FileKey = "alpha" | "beta";

interface SubtitleFixture {
	id: string;
	file: FileKey;
	language: string;
	label: string | null;
	format: "srt" | "vtt";
}

// Created in this order, so the default createdAt ordering is the id order.
const FIXTURES: SubtitleFixture[] = [
	{ id: "s1", file: "alpha", language: "en", label: "English", format: "srt" },
	{ id: "s2", file: "beta", language: "de", label: "Deutsch", format: "srt" },
	{ id: "s3", file: "alpha", language: "pl", label: null, format: "vtt" },
];

let fileIds: Record<FileKey, string>;

beforeEach(async () => {
	const client = db.client();
	fileIds = {
		alpha: await insertMovieMediaFile(client, "/movies/alpha.mkv", "meta-alpha"),
		beta: await insertMovieMediaFile(client, "/movies/beta.mkv", "meta-beta"),
	};
	await client.insert(schema.subtitles).values(
		FIXTURES.map((row, index) => ({
			id: row.id,
			mediaFileId: fileIds[row.file],
			language: row.language,
			label: row.label,
			format: row.format,
			filePath: `/subs/${row.id}.${row.format}`,
			createdAt: new Date(index * 1000),
			updatedAt: new Date(index * 1000),
		})),
	);
});

const idsOf = async (q: string): Promise<string[]> => {
	const page = await subtitlesRepository.findPage({ q, page: 1, limit: 50 });

	return page.data.map((row) => row.id);
};

describe("subtitlesRepository.findEmbeddedCandidates", () => {
	test("returns embedded tracks in a stable stream order and resumes after the last returned row", async () => {
		await db
			.client()
			.insert(schema.subtitles)
			.values([
				{ id: "track-y", mediaFileId: fileIds.alpha, language: "en", format: "subrip", type: "embedded", streamIndex: 5 },
				{ id: "track-z", mediaFileId: fileIds.alpha, language: "en", format: "subrip", type: "embedded", streamIndex: 2 },
				{ id: "track-w", mediaFileId: fileIds.alpha, language: "en", format: "subrip", type: "embedded", streamIndex: 9 },
				{ id: "track-x", mediaFileId: fileIds.alpha, language: "en", format: "subrip", type: "embedded", streamIndex: 6 },
			]);

		const first = await subtitlesRepository.findEmbeddedCandidates(2);
		const second = await subtitlesRepository.findEmbeddedCandidates(2, first.at(-1));

		expect(first.map((row) => row.id)).toEqual(["track-z", "track-y"]);
		expect(second.map((row) => row.id)).toEqual(["track-x", "track-w"]);
		expect(first.map((row) => row.mediaFilePath)).toEqual(["/movies/alpha.mkv", "/movies/alpha.mkv"]);
		expect(second.map((row) => row.mediaFilePath)).toEqual(["/movies/alpha.mkv", "/movies/alpha.mkv"]);
	});

	test("resumes across a media file boundary in media file order", async () => {
		await db
			.client()
			.insert(schema.subtitles)
			.values([
				{ id: "track-a3", mediaFileId: fileIds.alpha, language: "en", format: "subrip", type: "embedded", streamIndex: 3 },
				{ id: "track-a1", mediaFileId: fileIds.alpha, language: "en", format: "subrip", type: "embedded", streamIndex: 1 },
				{ id: "track-b5", mediaFileId: fileIds.beta, language: "en", format: "subrip", type: "embedded", streamIndex: 5 },
				{ id: "track-b2", mediaFileId: fileIds.beta, language: "en", format: "subrip", type: "embedded", streamIndex: 2 },
			]);

		const first = await subtitlesRepository.findEmbeddedCandidates(2);
		const second = await subtitlesRepository.findEmbeddedCandidates(2, first.at(-1));

		expect(first.map((row) => row.id)).toEqual(["track-a1", "track-a3"]);
		expect(second.map((row) => row.id)).toEqual(["track-b2", "track-b5"]);
	});
});

describe("subtitlesRepository.findPage text query", () => {
	test("matches the label case-insensitively", async () => {
		expect(await idsOf("ENGLISH")).toEqual(["s1"]);
	});

	test("matches the language and the media file id", async () => {
		expect(await idsOf("pl")).toEqual(["s3"]);
		expect(await idsOf(fileIds.beta)).toEqual(["s2"]);
	});

	test("treats % as literal text, so it matches nothing here", async () => {
		expect(await idsOf("%")).toEqual([]);
	});
});
