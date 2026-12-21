import { Database } from "bun:sqlite";
import { afterEach, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { removeTreeSync } from "@/utils/filesystem/directory.utils";

import { databaseMaintenanceRepository } from "./database-maintenance.repository";

let tempDir: string;

beforeAll(() => databaseFactory.migrate());

beforeEach(() => {
	tempDir = mkdtempSync(join(tmpdir(), "rv-backup-check-"));
});

afterEach(() => {
	removeTreeSync(tempDir);
});

test("runs the uploaded backup check in the maintenance worker", async () => {
	const path = join(tempDir, "corrupt.sqlite");
	writeFileSync(path, Buffer.concat([Buffer.from("SQLite format 3\0"), Buffer.alloc(256 * 1024, 0x7f)]));
	const worker = spyOn(globalThis, "Worker");
	try {
		const healthy = await databaseMaintenanceRepository.verifyBackupFile(path);

		expect(healthy).toBe(false);
		expect(worker.mock.calls.length).toBe(1);
		expect(String(worker.mock.calls[0]?.[0])).toContain("database-maintenance.worker.ts");
	} finally {
		worker.mockRestore();
	}
});

test("accepts a real backup whose quick check and migration journal pass in the child", async () => {
	const path = join(tempDir, "backup.sqlite");
	await databaseFactory.backup(path);

	expect(await databaseMaintenanceRepository.verifyBackupFile(path)).toBe(true);
});

test("reads a backup with a legacy v0 migrations journal instead of failing", async () => {
	const path = join(tempDir, "legacy-journal.sqlite");
	await databaseFactory.backup(path);
	const writable = new Database(path);
	const rows = writable.query("SELECT id, hash, created_at FROM __drizzle_migrations ORDER BY id").all() as Array<{
		id: number;
		hash: string;
		created_at: number;
	}>;
	writable.run("DROP TABLE __drizzle_migrations");
	writable.run("CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash text NOT NULL, created_at numeric)");
	for (const row of rows) {
		writable.run("INSERT INTO __drizzle_migrations (id, hash, created_at) VALUES (?, ?, ?)", [row.id, row.hash, row.created_at]);
	}
	writable.close();

	// A pre-v1 journal carries no tags; the count is still readable.
	expect(databaseMaintenanceRepository.getBackupMigrationTags(path)).toEqual([]);
	expect(databaseMaintenanceRepository.getBackupMigrationCount(path)).toBe(rows.length);
	expect(databaseMaintenanceRepository.inspectBackupContents(path)?.migrationTags).toEqual([]);
});

test("remaps paths in a staging copy without leaving a rollback journal behind", async () => {
	const path = join(tempDir, "remap.sqlite");
	await databaseFactory.backup(path);
	const writable = new Database(path);
	writable.run("PRAGMA journal_mode = WAL");
	writable.run(
		"INSERT INTO library_paths (id, library_id, stable_key, path, created_at, updated_at) VALUES ('lp-1', 'lib-1', 'lp-1', '/old/movies', 0, 0)",
	);
	writable.close();

	const result = databaseMaintenanceRepository.applyPathRemaps(path, [{ from: "/old", to: "/new" }]);

	expect(result.libraryPaths).toBe(1);
	expect(existsSync(`${path}-journal`)).toBe(false);
});

test("remaps subtitle, image and scan-queue paths too", async () => {
	const path = join(tempDir, "remap-extra.sqlite");
	await databaseFactory.backup(path);
	const writable = new Database(path);
	writable.run("PRAGMA journal_mode = WAL");
	writable.run(
		"INSERT INTO subtitles (id, media_file_id, language, format, type, file_path, created_at, updated_at) VALUES ('sub-1', 'mf-1', 'en', 'srt', 'external', '/old/movies/movie.en.srt', 0, 0)",
	);
	writable.run(
		"INSERT INTO images (id, stable_key, local_path, content_type, created_at, updated_at) VALUES ('img-1', 'poster-1', '/old/images/poster.webp', 'image/webp', 0, 0)",
	);
	writable.run(
		"INSERT INTO scan_findings (library_id, file_path, file_name, source, reason, created_at, updated_at) VALUES ('lib-1', '/old/movies/bad.mkv', 'bad.mkv', 'scan', 'probe_failed', 0, 0)",
	);
	writable.run("INSERT INTO scan_blocked_paths (library_id, path, created_at, updated_at) VALUES ('lib-1', '/old/movies/extras', 0, 0)");
	writable.close();

	const result = databaseMaintenanceRepository.applyPathRemaps(path, [{ from: "/old", to: "/new" }]);
	const reader = new Database(path, { readonly: true });
	try {
		expect(result).toEqual({ libraryPaths: 0, mediaFiles: 0 });
		expect(reader.query("SELECT file_path FROM subtitles WHERE id = 'sub-1'").get()).toEqual({ file_path: "/new/movies/movie.en.srt" });
		expect(reader.query("SELECT local_path FROM images WHERE id = 'img-1'").get()).toEqual({ local_path: "/new/images/poster.webp" });
		expect(reader.query("SELECT file_path FROM scan_findings WHERE library_id = 'lib-1'").get()).toEqual({
			file_path: "/new/movies/bad.mkv",
		});
		expect(reader.query("SELECT path FROM scan_blocked_paths WHERE library_id = 'lib-1'").get()).toEqual({ path: "/new/movies/extras" });
	} finally {
		reader.close();
	}
});
