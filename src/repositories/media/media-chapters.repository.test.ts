import { describe, expect, test } from "bun:test";

import { eq } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";

import { insertMovieMediaFile } from "../../../tests/helpers/media.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { mediaChaptersRepository } from "./media-chapters.repository";

const db = useTestDatabase();

function storedChapter(mediaFileId: string) {
	return mediaChaptersRepository.findByMediaFileId(mediaFileId);
}

describe("media chapters repository", () => {
	test("replaces the whole chapter list with ordered rows", async () => {
		const mediaFileId = await insertMovieMediaFile(db.client(), "/media/chapters.mkv");
		await mediaChaptersRepository.replaceChaptersForMediaFile(mediaFileId, [
			{ title: "Old opening", startSeconds: 0, endSeconds: 30, index: 0 },
		]);

		await mediaChaptersRepository.replaceChaptersForMediaFile(mediaFileId, [
			{ title: "Second", startSeconds: 600, endSeconds: 1200, index: 1 },
			{ title: "First", startSeconds: 0, endSeconds: 600, index: 0 },
		]);

		const rows = await storedChapter(mediaFileId);
		expect(rows.map((row) => [row.title, row.startSeconds, row.endSeconds, row.chapterIndex])).toEqual([
			["First", 0, 600, 0],
			["Second", 600, 1200, 1],
		]);
	});

	test("a freshly created file stores the probed chapters", async () => {
		const mediaFileId = await insertMovieMediaFile(db.client(), "/media/fresh.mkv");
		await mediaChaptersRepository.replaceChaptersForMediaFile(
			mediaFileId,
			[
				{ title: "Opening", startSeconds: 0, endSeconds: 90, index: 0 },
				{ title: "Main", startSeconds: 90, endSeconds: 1800, index: 1 },
			],
			{ created: true },
		);

		const rows = await storedChapter(mediaFileId);
		expect(rows.map((row) => [row.title, row.startSeconds, row.endSeconds, row.chapterIndex])).toEqual([
			["Opening", 0, 90, 0],
			["Main", 90, 1800, 1],
		]);
	});

	test("an empty probed list on a freshly created file stores no chapters", async () => {
		const mediaFileId = await insertMovieMediaFile(db.client(), "/media/fresh-empty.mkv");

		const returned = await mediaChaptersRepository.replaceChaptersForMediaFile(mediaFileId, [], { created: true });

		expect(returned).toEqual([]);
		expect(await storedChapter(mediaFileId)).toEqual([]);
	});

	test("an empty replacement clears every prior chapter", async () => {
		const mediaFileId = await insertMovieMediaFile(db.client(), "/media/cleared.mkv");
		await mediaChaptersRepository.replaceChaptersForMediaFile(mediaFileId, [
			{ title: "Only chapter", startSeconds: 0, endSeconds: 60, index: 0 },
		]);

		await mediaChaptersRepository.replaceChaptersForMediaFile(mediaFileId, []);

		expect(await storedChapter(mediaFileId)).toEqual([]);
	});

	test("a rejected replacement leaves the prior chapters intact", async () => {
		const mediaFileId = await insertMovieMediaFile(db.client(), "/media/rollback.mkv");
		await mediaChaptersRepository.replaceChaptersForMediaFile(mediaFileId, [{ title: "Kept", startSeconds: 0, endSeconds: 60, index: 0 }]);

		await mediaChaptersRepository
			.replaceChaptersForMediaFile(mediaFileId, [{ title: "Invalid", startSeconds: -1, endSeconds: 60, index: 0 }])
			.catch(() => undefined);

		const rows = await storedChapter(mediaFileId);
		expect(rows.map((row) => [row.title, row.startSeconds])).toEqual([["Kept", 0]]);
	});

	test("deleting a media file cascades to its chapters", async () => {
		const mediaFileId = await insertMovieMediaFile(db.client(), "/media/cascade.mkv");
		await mediaChaptersRepository.replaceChaptersForMediaFile(mediaFileId, [
			{ title: "Doomed", startSeconds: 0, endSeconds: 60, index: 0 },
		]);

		await db.client().delete(schema.mediaFiles).where(eq(schema.mediaFiles.id, mediaFileId));

		expect(await storedChapter(mediaFileId)).toEqual([]);
	});
});
