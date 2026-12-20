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

test("runs the uploaded backup check in a child process", async () => {
	const path = join(tempDir, "corrupt.sqlite");
	writeFileSync(path, Buffer.concat([Buffer.from("SQLite format 3\0"), Buffer.alloc(256 * 1024, 0x7f)]));
	const spawn = spyOn(Bun, "spawn");
	try {
		const healthy = await databaseMaintenanceRepository.verifyBackupFile(path);

		expect(healthy).toBe(false);
		expect(spawn.mock.calls.length).toBe(1);
	} finally {
		spawn.mockRestore();
	}
});

test("accepts a real backup whose quick check and migration journal pass in the child", async () => {
	const path = join(tempDir, "backup.sqlite");
	await databaseFactory.backup(path);

	expect(await databaseMaintenanceRepository.verifyBackupFile(path)).toBe(true);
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
