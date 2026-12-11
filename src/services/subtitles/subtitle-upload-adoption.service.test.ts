import { afterEach, expect, test } from "bun:test";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { eq } from "drizzle-orm";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { subtitlesService } from "@/modules/subtitles/core/subtitles.service";
import { normalizePath } from "@/utils/filesystem/path.utils";
import { insertMovieMediaFile } from "../../../tests/helpers/media.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { adoptUploadedSubtitles, reportSubtitleUploads, resolveSubtitleUploadDirectory } from "./subtitle-upload-adoption.service";

const db = useTestDatabase();
const SRT = "1\n00:00:01,000 --> 00:00:02,000\nHello\n";
let libraryRoot = "";
let directories: string[] = [];

afterEach(async () => {
	for (const directory of directories) await rm(directory, { recursive: true, force: true });
	if (libraryRoot) await rm(libraryRoot, { recursive: true, force: true });
	directories = [];
});

async function seedUpload(language: string, label: string): Promise<{ mediaFileId: string; filePath: string; directory: string }> {
	libraryRoot = await mkdtemp(join(tmpdir(), "rv-upload-adopt-"));
	const filePath = normalizePath(resolve(join(libraryRoot, "movie.mkv")));
	const mediaFileId = await insertMovieMediaFile(db.client(), filePath, `upload-adopt-${language}`);
	const directory = resolveSubtitleUploadDirectory({ filePath, language, label, format: "srt" });
	directories = [...directories, directory];
	await subtitlesService.upload({ mediaFileId, language, label }, new File([SRT], "movie.srt", { type: "application/x-subrip" }));

	return { mediaFileId, filePath, directory };
}

async function clearSubtitleRows(): Promise<void> {
	await db.client().delete(schema.subtitles);
}

function manifestIds(files: string[]): string[] {
	return files.flatMap((name) => (name.startsWith("upload-manifest-") ? [name.slice("upload-manifest-".length, -".json".length)] : []));
}

test("adoption recreates rows with their recorded identity without copying the files", async () => {
	const { mediaFileId, filePath, directory } = await seedUpload("pl", "Polski");
	const [before] = await db.client().select().from(schema.subtitles);
	const subtitleId = before?.id ?? "";
	const manifest = (await Bun.file(join(directory, `upload-manifest-${subtitleId}.json`)).json()) as { fileName: string };
	const storedPath = join(directory, manifest.fileName);
	const filesBefore = await readdir(directory);
	await clearSubtitleRows();

	const result = await adoptUploadedSubtitles();

	const rows = await db.client().select().from(schema.subtitles);
	const filesAfter = await readdir(directory);
	expect(result.items).toContainEqual({ subtitleId, filePath, status: "adopted", code: "subtitle_upload.adopted" });
	expect(rows).toMatchObject([
		{ id: subtitleId, mediaFileId, filePath: storedPath, language: "pl", label: "Polski", format: "srt", type: "external" },
	]);
	expect(await Bun.file(storedPath).text()).toBe(SRT);
	expect(filesAfter).toEqual(filesBefore);
	expect(manifestIds(filesAfter)).toEqual([subtitleId]);
});

test("a dry run leaves the database empty and a later apply restores the row", async () => {
	const { filePath } = await seedUpload("pl", "Polski");
	const [before] = await db.client().select().from(schema.subtitles);
	const subtitleId = before?.id ?? "";
	await clearSubtitleRows();

	const dryRun = await adoptUploadedSubtitles({ dryRun: true });
	const emptyRows = await db.client().select({ id: schema.subtitles.id }).from(schema.subtitles);
	const applied = await adoptUploadedSubtitles({ dryRun: false });
	const restored = await db.client().select({ id: schema.subtitles.id }).from(schema.subtitles).where(eq(schema.subtitles.id, subtitleId));

	expect(dryRun.dryRun).toBe(true);
	expect(dryRun.items).toContainEqual({ subtitleId, filePath, status: "skipped", code: "subtitle_upload.dry_run" });
	expect(emptyRows).toEqual([]);
	expect(applied.items).toContainEqual({ subtitleId, filePath, status: "adopted", code: "subtitle_upload.adopted" });
	expect(restored).toEqual([{ id: subtitleId }]);
});

test("status reports a manifest whose video is no longer in the database as an orphan", async () => {
	const { mediaFileId } = await seedUpload("pl", "Polski");
	const [before] = await db.client().select().from(schema.subtitles);
	const subtitleId = before?.id ?? "";
	await db.client().delete(schema.mediaFiles).where(eq(schema.mediaFiles.id, mediaFileId));

	const report = await reportSubtitleUploads();

	expect(report.items).toContainEqual({
		subtitleId,
		filePath: join(libraryRoot, "movie.mkv"),
		status: "failed",
		code: "subtitle_upload.media_missing",
	});
});
