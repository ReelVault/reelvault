import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { eq } from "drizzle-orm";

import { schema } from "@/integrations/drizzle-orm/database.schema";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { insertMovieMediaFile } from "../../../tests/helpers/media.fixture";
import { insertLibraries, insertLibraryPaths, selectAdminAuditLogs, selectMediaFiles } from "../../../tests/helpers/rows.fixture";
import { useTestDatabase } from "../../../tests/helpers/test-database.helper";
import { waitFor } from "../../../tests/helpers/wait.helper";
import { pluginMediaWriteService } from "./plugin.media-write";

const PLUGIN_ID = "org.reelvault.media-writer";
const db = useTestDatabase();
let tempDirs: string[] = [];
let nextId = 0;

async function seedFile(fileName = "movie.mkv") {
	const root = mkdtempSync(join(tmpdir(), "rv-plugin-media-"));
	tempDirs.push(root);
	await Bun.write(join(root, fileName), "video bytes");
	const metadataId = `meta-${++nextId}`;
	const fileId = await insertMovieMediaFile(db.client(), join(root, fileName), metadataId);
	const [row] = await db
		.client()
		.select({ libraryId: schema.mediaFiles.libraryId })
		.from(schema.mediaFiles)
		.where(eq(schema.mediaFiles.id, fileId));
	await insertLibraryPaths(db.client(), { libraryId: row?.libraryId ?? "", path: root, stableKey: `root-${metadataId}` });

	return { root, fileId, source: join(root, fileName) };
}

beforeEach(() => {
	tempDirs = [];
	nextId = 0;
});

afterEach(() => {
	for (const dir of tempDirs.toReversed()) removeTreeSync(dir);
});

describe("plugin media writes", () => {
	test("renames a confined library file and updates the row with plugin attribution", async () => {
		const { root, fileId, source } = await seedFile();

		const result = await pluginMediaWriteService.rename(PLUGIN_ID, fileId, "renamed.mkv");

		expect(result).toMatchObject({ id: fileId, fileName: "renamed.mkv", filePath: join(root, "renamed.mkv") });
		expect(await selectMediaFiles(db.client())).toMatchObject([
			{ id: fileId, fileName: "renamed.mkv", filePath: join(root, "renamed.mkv") },
		]);
		expect(existsSync(source)).toBe(false);
		expect(existsSync(join(root, "renamed.mkv"))).toBe(true);
		await waitFor(async () => (await selectAdminAuditLogs(db.client())).some((entry) => entry.resourceType === "media_file"));
		const audit = (await selectAdminAuditLogs(db.client())).find((entry) => entry.resourceType === "media_file");
		expect(audit).toMatchObject({ action: "update", resourceId: fileId, resourceName: `plugin:${PLUGIN_ID}` });
		expect(JSON.parse(audit?.afterJson ?? "null")).toMatchObject({ fileName: "renamed.mkv" });
	});

	test("moves a file into a relative directory inside its active library root", async () => {
		const { root, fileId } = await seedFile();
		mkdirSync(join(root, "Subs"));

		const result = await pluginMediaWriteService.move(PLUGIN_ID, fileId, "Subs");

		expect(result.filePath).toBe(join(root, "Subs", "movie.mkv"));
		expect(await selectMediaFiles(db.client())).toMatchObject([{ id: fileId, filePath: join(root, "Subs", "movie.mkv") }]);
		expect(existsSync(join(root, "Subs", "movie.mkv"))).toBe(true);
	});

	test("moves a file into an absolute directory inside its own library root", async () => {
		const { root, fileId } = await seedFile();
		const target = join(root, "Absolute");
		mkdirSync(target);

		const result = await pluginMediaWriteService.move(PLUGIN_ID, fileId, target);

		expect(result.filePath).toBe(join(target, "movie.mkv"));
		expect(await selectMediaFiles(db.client())).toMatchObject([{ id: fileId, filePath: join(target, "movie.mkv") }]);
		expect(existsSync(join(target, "movie.mkv"))).toBe(true);
	});

	test("refuses an absolute move into another library's root", async () => {
		const { root, fileId } = await seedFile();
		const otherRoot = mkdtempSync(join(tmpdir(), "rv-plugin-media-other-"));
		tempDirs.push(otherRoot);
		const [otherLibrary] = await insertLibraries(db.client(), { name: "Other", type: "movies" });
		await insertLibraryPaths(db.client(), { libraryId: otherLibrary?.id ?? "", path: otherRoot, stableKey: "other-root" });

		await expect(pluginMediaWriteService.move(PLUGIN_ID, fileId, otherRoot)).rejects.toMatchObject({
			code: "plugin.media.target_invalid",
		});
		expect(await selectMediaFiles(db.client())).toMatchObject([{ id: fileId, filePath: join(root, "movie.mkv") }]);
		expect(existsSync(join(root, "movie.mkv"))).toBe(true);
		expect(existsSync(join(otherRoot, "movie.mkv"))).toBe(false);
	});

	test("deletes the row without the file by default", async () => {
		const { fileId, source } = await seedFile();

		await expect(pluginMediaWriteService.delete(PLUGIN_ID, fileId)).resolves.toEqual({ success: true });

		expect(await selectMediaFiles(db.client())).toEqual([]);
		expect(existsSync(source)).toBe(true);
		await waitFor(async () => (await selectAdminAuditLogs(db.client())).some((entry) => entry.resourceType === "media_file"));
		const audit = (await selectAdminAuditLogs(db.client())).find((entry) => entry.resourceType === "media_file");
		expect(audit).toMatchObject({ action: "delete", resourceId: fileId, resourceName: `plugin:${PLUGIN_ID}` });
	});

	test("deletes the confined file when deleteFile is set", async () => {
		const { fileId, source } = await seedFile();

		await pluginMediaWriteService.delete(PLUGIN_ID, fileId, { deleteFile: true });

		expect(await selectMediaFiles(db.client())).toEqual([]);
		expect(existsSync(source)).toBe(false);
	});

	test("refuses traversal in file names and target directories", async () => {
		const { fileId } = await seedFile();

		await expect(pluginMediaWriteService.rename(PLUGIN_ID, fileId, "../escape.mkv")).rejects.toMatchObject({
			code: "plugin.media.file_name_invalid",
		});
		await expect(pluginMediaWriteService.move(PLUGIN_ID, fileId, "../outside")).rejects.toMatchObject({
			code: "plugin.media.traversal",
		});
	});

	test("refuses a symlinked parent that escapes the library root", async () => {
		const { root, fileId } = await seedFile();
		const outside = mkdtempSync(join(tmpdir(), "rv-plugin-outside-"));
		tempDirs.push(outside);
		await Bun.write(join(outside, "linked.mkv"), "secret bytes");
		symlinkSync(outside, join(root, "link"));
		const linkedId = await insertMovieMediaFile(db.client(), join(root, "link", "linked.mkv"), "meta-linked");

		await expect(pluginMediaWriteService.rename(PLUGIN_ID, linkedId, "new-name.mkv")).rejects.toMatchObject({
			code: "plugin.media.source_invalid",
		});
		await expect(pluginMediaWriteService.move(PLUGIN_ID, fileId, "link")).rejects.toMatchObject({
			code: "plugin.media.target_invalid",
		});
	});

	test("refuses a move onto an occupied target", async () => {
		const { root, fileId } = await seedFile();
		await Bun.write(join(root, "taken.mkv"), "other bytes");

		await expect(pluginMediaWriteService.rename(PLUGIN_ID, fileId, "taken.mkv")).rejects.toMatchObject({
			code: "plugin.media.target_collision",
		});
		expect(await selectMediaFiles(db.client())).toMatchObject([{ id: fileId, fileName: "movie.mkv" }]);
	});
});
