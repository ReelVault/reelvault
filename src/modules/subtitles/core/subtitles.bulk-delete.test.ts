import { expect, test } from "bun:test";
import { dirname, join } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { subtitleVttPath } from "@/modules/subtitles/files/subtitle-path.utils";
import { responseBodyEpoch } from "@/utils/cache/response-body.cache";
import { createDirectory } from "@/utils/filesystem/directory.utils";

import { insertMovieMediaFile } from "../../../../tests/helpers/media.fixture";
import { useTestDatabase } from "../../../../tests/helpers/test-database.helper";
import { subtitlesService } from "./subtitles.service";

const db = useTestDatabase();

/** Embedded rows of one media file; language and stream index differ because both are unique per media file. */
async function seedEmbedded(mediaFileId: string, ids: string[]): Promise<void> {
	await db
		.client()
		.insert(schema.subtitles)
		.values(
			ids.map((id, index) => ({
				id,
				mediaFileId,
				language: `lang-${index}`,
				format: "subrip",
				type: "embedded" as const,
				streamIndex: index + 2,
			})),
		);
}

test("bulk delete removes each subtitle once and reports a missing one by its code", async () => {
	const client = db.client();
	const mediaFileId = await insertMovieMediaFile(client, "/media/movie.mkv", "meta-1");
	await client.insert(schema.subtitles).values([
		{ id: "sub-1", mediaFileId, language: "eng", format: "subrip", type: "embedded", streamIndex: 2 },
		{ id: "sub-2", mediaFileId, language: "pol", format: "subrip", type: "embedded", streamIndex: 3 },
	]);

	const outcome = await subtitlesService.bulkDelete(["sub-1", "sub-missing", "sub-1", "sub-2"]);

	expect(outcome).toEqual({
		dryRun: false,
		summary: { ok: 2, failed: 1, skipped: 0 },
		results: [
			{ id: "sub-1", status: "ok" },
			{ id: "sub-missing", status: "error", code: "entity.not_found" },
			{ id: "sub-2", status: "ok" },
		],
	});
	expect(await client.select({ id: schema.subtitles.id }).from(schema.subtitles)).toEqual([]);
});

test("bulk delete of one subtitle flushes the response cache once", async () => {
	const client = db.client();
	const mediaFileId = await insertMovieMediaFile(client, "/media/movie.mkv", "meta-1");
	await seedEmbedded(mediaFileId, ["sub-1"]);

	const epochBefore = responseBodyEpoch();
	const outcome = await subtitlesService.bulkDelete(["sub-1"]);

	expect(outcome).toEqual({ dryRun: false, summary: { ok: 1, failed: 0, skipped: 0 }, results: [{ id: "sub-1", status: "ok" }] });
	expect(responseBodyEpoch()).toBe(epochBefore + 1);
	expect(await client.select({ id: schema.subtitles.id }).from(schema.subtitles)).toEqual([]);
});

test("bulk delete reports a failing id mid-bulk and flushes the response cache once for the rest", async () => {
	const client = db.client();
	const mediaFileId = await insertMovieMediaFile(client, "/media/movie.mkv", "meta-1");
	await seedEmbedded(mediaFileId, ["sub-1", "sub-2"]);

	const epochBefore = responseBodyEpoch();
	const outcome = await subtitlesService.bulkDelete(["sub-1", "sub-missing", "sub-2"]);

	expect(outcome).toEqual({
		dryRun: false,
		summary: { ok: 2, failed: 1, skipped: 0 },
		results: [
			{ id: "sub-1", status: "ok" },
			{ id: "sub-missing", status: "error", code: "entity.not_found" },
			{ id: "sub-2", status: "ok" },
		],
	});
	expect(responseBodyEpoch()).toBe(epochBefore + 1);
	expect(await client.select({ id: schema.subtitles.id }).from(schema.subtitles)).toEqual([]);
});

test("bulk delete of 200 subtitles flushes the response cache once and removes every row", async () => {
	const client = db.client();
	const mediaFileId = await insertMovieMediaFile(client, "/media/movie.mkv", "meta-1");
	const ids = Array.from({ length: 200 }, (_unused, index) => `sub-${index + 1}`);
	await seedEmbedded(mediaFileId, ids);

	const epochBefore = responseBodyEpoch();
	const outcome = await subtitlesService.bulkDelete(ids);

	expect(outcome.results.length).toBe(200);
	expect(outcome.results.every((result) => result.status === "ok")).toBe(true);
	expect(outcome.results[0]).toEqual({ id: "sub-1", status: "ok" });
	expect(outcome.results[199]).toEqual({ id: "sub-200", status: "ok" });
	expect(responseBodyEpoch()).toBe(epochBefore + 1);
	expect(await client.select({ id: schema.subtitles.id }).from(schema.subtitles)).toEqual([]);
});

test("bulk delete of only missing subtitles leaves the response cache unflushed", async () => {
	const client = db.client();
	const mediaFileId = await insertMovieMediaFile(client, "/media/movie.mkv", "meta-1");
	await seedEmbedded(mediaFileId, ["sub-keep"]);

	const epochBefore = responseBodyEpoch();
	const outcome = await subtitlesService.bulkDelete(["sub-missing-a", "sub-missing-b"]);

	expect(outcome).toEqual({
		dryRun: false,
		summary: { ok: 0, failed: 2, skipped: 0 },
		results: [
			{ id: "sub-missing-a", status: "error", code: "entity.not_found" },
			{ id: "sub-missing-b", status: "error", code: "entity.not_found" },
		],
	});
	expect(responseBodyEpoch()).toBe(epochBefore);
	expect(await client.select({ id: schema.subtitles.id }).from(schema.subtitles)).toEqual([{ id: "sub-keep" }]);
});

test("bulk delete removes a source file shared by two subtitles", async () => {
	const client = db.client();
	const mediaFileId = await insertMovieMediaFile(client, "/media/movie.mkv", "meta-1");
	const sharedPath = join(serverConfig.paths.subtitles, "shared-source.srt");
	await createDirectory(dirname(sharedPath));
	await Bun.write(sharedPath, "1\n00:00:01,000 --> 00:00:02,000\nshared\n");
	await client.insert(schema.subtitles).values([
		{ id: "sub-1", mediaFileId, language: "eng", format: "subrip", type: "external", filePath: sharedPath },
		{ id: "sub-2", mediaFileId, language: "pol", format: "subrip", type: "external", filePath: sharedPath },
	]);

	const outcome = await subtitlesService.bulkDelete(["sub-1", "sub-2"]);

	expect(outcome).toEqual({
		dryRun: false,
		summary: { ok: 2, failed: 0, skipped: 0 },
		results: [
			{ id: "sub-1", status: "ok" },
			{ id: "sub-2", status: "ok" },
		],
	});
	expect(await Bun.file(sharedPath).exists()).toBeFalse();
	expect(await client.select({ id: schema.subtitles.id }).from(schema.subtitles)).toEqual([]);
});

test("bulk delete succeeds when the subtitle files are already gone", async () => {
	const client = db.client();
	const mediaFileId = await insertMovieMediaFile(client, "/media/movie.mkv", "meta-1");
	await client.insert(schema.subtitles).values({
		id: "sub-1",
		mediaFileId,
		language: "eng",
		format: "subrip",
		type: "external",
		filePath: join(serverConfig.paths.subtitles, "never-existed.srt"),
	});
	await client.insert(schema.subtitles).values({
		id: "sub-2",
		mediaFileId,
		language: "pol",
		format: "subrip",
		type: "embedded",
		streamIndex: 2,
	});

	const outcome = await subtitlesService.bulkDelete(["sub-1", "sub-2"]);

	expect(outcome).toEqual({
		dryRun: false,
		summary: { ok: 2, failed: 0, skipped: 0 },
		results: [
			{ id: "sub-1", status: "ok" },
			{ id: "sub-2", status: "ok" },
		],
	});
	expect(await client.select({ id: schema.subtitles.id }).from(schema.subtitles)).toEqual([]);
});

test("bulk delete removes the cached rendition of an embedded subtitle without a source file", async () => {
	const client = db.client();
	const mediaFileId = await insertMovieMediaFile(client, "/media/movie.mkv", "meta-1");
	await client.insert(schema.subtitles).values({
		id: "sub-1",
		mediaFileId,
		language: "eng",
		format: "subrip",
		type: "embedded",
		streamIndex: 2,
	});
	const vttPath = subtitleVttPath(serverConfig.paths.subtitles, "sub-1");
	await createDirectory(dirname(vttPath));
	await Bun.write(vttPath, "WEBVTT\n");

	const outcome = await subtitlesService.bulkDelete(["sub-1"]);

	expect(outcome).toEqual({ dryRun: false, summary: { ok: 1, failed: 0, skipped: 0 }, results: [{ id: "sub-1", status: "ok" }] });
	expect(await Bun.file(vttPath).exists()).toBeFalse();
	expect(await client.select({ id: schema.subtitles.id }).from(schema.subtitles)).toEqual([]);
});
