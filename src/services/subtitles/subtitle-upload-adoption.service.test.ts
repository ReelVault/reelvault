import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";

import { eq } from "drizzle-orm";

import { serverConfig } from "@/config/server/server.config";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { subtitlesService } from "@/modules/subtitles/core/subtitles.service";
import { normalizePath } from "@/utils/filesystem/path.utils";

import { insertMovieMediaFile } from "../../../tests/helpers/media.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import {
	adoptUploadedSubtitles,
	reportSubtitleUploads,
	resolveSubtitleUploadDirectory,
	SUBTITLE_UPLOAD_ROOT,
} from "./subtitle-upload-adoption.service";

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

interface DiskUpload {
	readonly subtitleId: string;
	readonly filePath: string;
	readonly directory: string;
	readonly storedPath: string;
	readonly manifestPath: string;
}

/** Writes one upload exactly as the upload path leaves it on disk, for media the database knows. */
async function seedUploadOnDisk(input: { subtitleId: string; language: string; label: string }): Promise<DiskUpload> {
	const root = await mkdtemp(join(tmpdir(), "rv-upload-adopt-disk-"));
	directories = [...directories, root];
	const filePath = normalizePath(resolve(join(root, "movie.mkv")));
	await insertMovieMediaFile(db.client(), filePath, `upload-adopt-disk-${input.subtitleId}`);
	const directory = resolveSubtitleUploadDirectory({ filePath, language: input.language, label: input.label, format: "srt" });
	directories = [...directories, directory];
	await mkdir(directory, { recursive: true });
	const fileName = `${input.language}.srt`;
	const storedPath = join(directory, fileName);
	const manifestPath = join(directory, `upload-manifest-${input.subtitleId}.json`);
	const manifest = {
		version: 1,
		pathKey: basename(directory),
		filePath,
		language: input.language,
		label: input.label,
		format: "srt",
		fileName,
		contentHash: createHash("sha256").update(SRT).digest("hex"),
		size: Buffer.byteLength(SRT),
		subtitleId: input.subtitleId,
	};
	await writeFile(storedPath, SRT);
	await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);

	return { subtitleId: input.subtitleId, filePath, directory, storedPath, manifestPath };
}

async function adoptedRowIds(): Promise<string[]> {
	const rows = await db.client().select({ id: schema.subtitles.id }).from(schema.subtitles);

	return rows.map((row) => row.id).toSorted();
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

test("a malformed manifest is reported invalid while the valid uploads around it are adopted", async () => {
	const first = await seedUploadOnDisk({ subtitleId: "invalid-first", language: "pl", label: "Polski" });
	const second = await seedUploadOnDisk({ subtitleId: "invalid-second", language: "en", label: "English" });
	const badDirectory = join(serverConfig.paths.subtitles, SUBTITLE_UPLOAD_ROOT, "ab", `ab${"c".repeat(62)}`);
	directories = [...directories, badDirectory];
	await mkdir(badDirectory, { recursive: true });
	await writeFile(join(badDirectory, "upload-manifest-invalid-bad.json"), "{not json\n");

	const result = await adoptUploadedSubtitles();

	expect(result.items).toContainEqual({
		subtitleId: first.subtitleId,
		filePath: first.filePath,
		status: "adopted",
		code: "subtitle_upload.adopted",
	});
	expect(result.items).toContainEqual({
		subtitleId: second.subtitleId,
		filePath: second.filePath,
		status: "adopted",
		code: "subtitle_upload.adopted",
	});
	expect(result.items).toContainEqual({
		subtitleId: "invalid-bad",
		filePath: "",
		status: "failed",
		code: "subtitle_upload.invalid_manifest",
	});
	expect(await adoptedRowIds()).toEqual(["invalid-first", "invalid-second"]);
});

test("an unreadable manifest is reported invalid while a later upload is still adopted", async () => {
	const first = await seedUploadOnDisk({ subtitleId: "unreadable-first", language: "pl", label: "Polski" });
	const second = await seedUploadOnDisk({ subtitleId: "unreadable-second", language: "en", label: "English" });
	await chmod(first.manifestPath, 0o000);

	const result = await adoptUploadedSubtitles();

	expect(result.items).toContainEqual({
		subtitleId: first.subtitleId,
		filePath: "",
		status: "failed",
		code: "subtitle_upload.invalid_manifest",
	});
	expect(result.items).toContainEqual({
		subtitleId: second.subtitleId,
		filePath: second.filePath,
		status: "adopted",
		code: "subtitle_upload.adopted",
	});
	expect(await adoptedRowIds()).toEqual(["unreadable-second"]);
});

test("an unreadable stored file fails its upload while a later upload is still adopted", async () => {
	const first = await seedUploadOnDisk({ subtitleId: "stored-unreadable-first", language: "pl", label: "Polski" });
	const second = await seedUploadOnDisk({ subtitleId: "stored-unreadable-second", language: "en", label: "English" });
	await chmod(first.storedPath, 0o000);

	const result = await adoptUploadedSubtitles();

	expect(result.items).toContainEqual({
		subtitleId: first.subtitleId,
		filePath: first.filePath,
		status: "failed",
		code: "subtitle_upload.failed",
	});
	expect(result.items).toContainEqual({
		subtitleId: second.subtitleId,
		filePath: second.filePath,
		status: "adopted",
		code: "subtitle_upload.adopted",
	});
	expect(await adoptedRowIds()).toEqual(["stored-unreadable-second"]);
});

test("the second duplicate manifest for one identity fails while the first is adopted", async () => {
	const first = await seedUploadOnDisk({ subtitleId: "duplicate-a", language: "pl", label: "Polski" });
	const other = await seedUploadOnDisk({ subtitleId: "duplicate-other", language: "en", label: "English" });
	const duplicateManifest = {
		version: 1,
		pathKey: basename(first.directory),
		filePath: first.filePath,
		language: "pl",
		label: "Polski",
		format: "srt",
		fileName: basename(first.storedPath),
		contentHash: createHash("sha256").update(SRT).digest("hex"),
		size: Buffer.byteLength(SRT),
		subtitleId: "duplicate-b",
	};
	await writeFile(join(first.directory, "upload-manifest-duplicate-b.json"), `${JSON.stringify(duplicateManifest, null, 2)}\n`);

	const result = await adoptUploadedSubtitles();

	expect(result.items).toContainEqual({
		subtitleId: "duplicate-a",
		filePath: first.filePath,
		status: "adopted",
		code: "subtitle_upload.adopted",
	});
	expect(result.items).toContainEqual({
		subtitleId: "duplicate-b",
		filePath: first.filePath,
		status: "failed",
		code: "subtitle_upload.failed",
	});
	expect(result.items).toContainEqual({
		subtitleId: other.subtitleId,
		filePath: other.filePath,
		status: "adopted",
		code: "subtitle_upload.adopted",
	});
	expect(await adoptedRowIds()).toEqual(["duplicate-a", "duplicate-other"]);
});

test("missing and tampered stored files fail while the valid upload is adopted", async () => {
	const missing = await seedUploadOnDisk({ subtitleId: "stored-missing", language: "pl", label: "Polski" });
	const tampered = await seedUploadOnDisk({ subtitleId: "stored-tampered", language: "en", label: "English" });
	const valid = await seedUploadOnDisk({ subtitleId: "stored-valid", language: "de", label: "Deutsch" });
	await rm(missing.storedPath, { force: true });
	await writeFile(tampered.storedPath, "X".repeat(Buffer.byteLength(SRT)));

	const result = await adoptUploadedSubtitles();

	expect(result.items).toContainEqual({
		subtitleId: missing.subtitleId,
		filePath: missing.filePath,
		status: "failed",
		code: "subtitle_upload.file_missing",
	});
	expect(result.items).toContainEqual({
		subtitleId: tampered.subtitleId,
		filePath: tampered.filePath,
		status: "failed",
		code: "subtitle_upload.content_mismatch",
	});
	expect(result.items).toContainEqual({
		subtitleId: valid.subtitleId,
		filePath: valid.filePath,
		status: "adopted",
		code: "subtitle_upload.adopted",
	});
	expect(await adoptedRowIds()).toEqual(["stored-valid"]);
});

test("sixty uploads are adopted in manifest order with every row recreated", async () => {
	const seeds: DiskUpload[] = [];
	for (let index = 0; index < 60; index++) {
		seeds.push(await seedUploadOnDisk({ subtitleId: `many-${String(index).padStart(3, "0")}`, language: `l${index}`, label: `L${index}` }));
	}
	const orderedSeeds = seeds.toSorted((left, right) => left.manifestPath.localeCompare(right.manifestPath));

	const dryRun = await adoptUploadedSubtitles({ dryRun: true });
	const applied = await adoptUploadedSubtitles();

	expect(dryRun.items).toEqual(
		orderedSeeds.map((seed) => ({
			subtitleId: seed.subtitleId,
			filePath: seed.filePath,
			status: "skipped",
			code: "subtitle_upload.dry_run",
		})),
	);
	expect(applied.items).toEqual(
		orderedSeeds.map((seed) => ({
			subtitleId: seed.subtitleId,
			filePath: seed.filePath,
			status: "adopted",
			code: "subtitle_upload.adopted",
		})),
	);
	expect(await adoptedRowIds()).toEqual(seeds.map((seed) => seed.subtitleId).toSorted());
});

test("an empty upload directory reports no manifests and adopts nothing", async () => {
	await rm(join(serverConfig.paths.subtitles, SUBTITLE_UPLOAD_ROOT), { recursive: true, force: true });

	const report = await reportSubtitleUploads();
	const result = await adoptUploadedSubtitles();

	expect(report).toEqual({ manifests: 0, adoptable: 0, alreadyPresent: 0, orphans: 0, conflicts: 0, items: [] });
	expect(result).toEqual({ dryRun: false, items: [] });
});
