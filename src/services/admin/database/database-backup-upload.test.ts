import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { systemSettingsStore } from "@/config/system-settings.store";
import { removeTree } from "@/utils/filesystem/directory.utils";

import { backupManifestPath } from "./backup-manifest.utils";
import { databaseBackupService } from "./database-backup.service";

const UPLOAD_SETTING = "system.database.backupUploadEnabled";
const ORIGINAL_BACKUPS_DIR = serverConfig.paths.backups;
const uploadedFileNames: string[] = [];
let fixtureDir: string;
let backupsDir: string;

beforeEach(async () => {
	fixtureDir = await mkdtemp(join(tmpdir(), "reelvault-backup-upload-test-"));
	// Hermetic backups root: the preload's shared data directory is rewritten and
	// removed by other files in the same worker process, which made this suite fail
	// with ENOENT on `backups/` in the randomized nightly run.
	backupsDir = join(fixtureDir, "backups");
	// Boot creates the data directories; the sweep helpers read the upload staging area.
	await mkdir(backupsDir, { recursive: true });
	systemSettingsStore.setRuntimeValue("paths.backups", backupsDir);
});

afterEach(async () => {
	systemSettingsStore.setRuntimeValue(UPLOAD_SETTING, false);
	for (const fileName of uploadedFileNames.splice(0)) await databaseBackupService.deleteBackup(fileName);
	systemSettingsStore.setRuntimeValue("paths.backups", ORIGINAL_BACKUPS_DIR);
	await removeTree(fixtureDir);
});

/** Writes a small SQLite database with the given tables and returns it as an upload. */
async function sqliteUpload(tables: string[]): Promise<File> {
	const path = join(fixtureDir, "source.db");
	const db = new Database(path);
	for (const table of tables) db.run(`CREATE TABLE ${table} (id INTEGER)`);
	db.close();

	return new File([await Bun.file(path).arrayBuffer()], "server.sqlite");
}

async function stagingFilesLeft(): Promise<string[]> {
	return (await readdir(serverConfig.paths.backups)).filter((name) => name.startsWith(".upload-"));
}

describe("DatabaseBackupService.uploadBackup", () => {
	it("stores a ReelVault database under the upload name and leaves no staging file", async () => {
		systemSettingsStore.setRuntimeValue(UPLOAD_SETTING, true);
		const upload = await sqliteUpload(["__drizzle_migrations"]);

		const backup = await databaseBackupService.uploadBackup(upload);
		uploadedFileNames.push(backup.fileName);

		expect(backup.fileName.startsWith("reelvault_backup_upload_")).toBe(true);
		expect(backup.filePath.startsWith(backupsDir)).toBe(true);
		expect(backup.sizeBytes).toBe(upload.size);
		expect(backup.manifestStatus).toBe("valid");
		expect(((await stat(backup.filePath)).mode & 0o777).toString(8)).toBe("600");
		expect((await import("node:fs")).existsSync(backupManifestPath(backup.filePath))).toBe(true);
		expect((await databaseBackupService.listBackups()).map((item) => item.fileName)).toContain(backup.fileName);
		expect(await stagingFilesLeft()).toEqual([]);
	});

	it("refuses uploads while the setting is off", async () => {
		systemSettingsStore.setRuntimeValue(UPLOAD_SETTING, false);
		const upload = await sqliteUpload(["__drizzle_migrations"]);

		await expect(databaseBackupService.uploadBackup(upload)).rejects.toMatchObject({ code: "database.backup_upload_disabled" });
		expect((await databaseBackupService.listBackups()).some((item) => item.fileName.includes("_upload_"))).toBe(false);
	});

	it("refuses a file that does not start with the SQLite header", async () => {
		systemSettingsStore.setRuntimeValue(UPLOAD_SETTING, true);
		const upload = new File(["not a database at all"], "server.sqlite");

		await expect(databaseBackupService.uploadBackup(upload)).rejects.toMatchObject({ code: "database.backup_invalid" });
		expect(await stagingFilesLeft()).toEqual([]);
	});

	it("refuses a SQLite file without the migration journal and leaves nothing behind", async () => {
		systemSettingsStore.setRuntimeValue(UPLOAD_SETTING, true);
		const upload = await sqliteUpload(["metadata"]);

		await expect(databaseBackupService.uploadBackup(upload)).rejects.toMatchObject({ code: "database.backup_invalid" });
		expect(await stagingFilesLeft()).toEqual([]);
		expect((await databaseBackupService.listBackups()).some((item) => item.fileName.includes("_upload_"))).toBe(false);
	});
});
