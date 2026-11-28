import { Database } from "bun:sqlite";
import { beforeAll, describe, expect, it } from "bun:test";
import { existsSync } from "node:fs";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import { serverConfig } from "@/config/server/server.config";
import { SERVER_VERSION } from "@/config/version.constants";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { backupManifestPath } from "./backup-manifest.utils";
import { databaseBackupService } from "./database-backup.service";

const BACKUP_NAME_PATTERN = /^reelvault_backup_.+\.sqlite$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;
const RELEASE_TAG_PATTERN = /_release$/;

beforeAll(() => databaseFactory.migrate());

describe("DatabaseBackupService", () => {
	it("creates a backup that opens as a sound SQLite file of the reported size, and lists it", async () => {
		const backup = await databaseBackupService.createBackup();
		const backupPath = join(serverConfig.paths.backups, backup.fileName);

		try {
			expect(backup.fileName).toMatch(BACKUP_NAME_PATTERN);
			expect(backup.sizeBytes).toBe((await stat(backupPath)).size);
			const snapshot = new Database(backupPath, { readonly: true });
			try {
				expect(snapshot.query("PRAGMA integrity_check").get()).toEqual({ integrity_check: "ok" });
			} finally {
				snapshot.close();
			}
			expect((await databaseBackupService.listBackups()).some((item) => item.fileName === backup.fileName)).toBe(true);
		} finally {
			// A failed assertion must not leave the backup behind in the shared backups folder.
			await databaseBackupService.deleteBackup(backup.fileName);
		}
	});

	it("lists a newly created backup with a manifest that describes its file", async () => {
		const backup = await databaseBackupService.createBackup();
		const backupPath = join(serverConfig.paths.backups, backup.fileName);

		try {
			expect(backup.manifestStatus).toBe("valid");
			expect(existsSync(backupManifestPath(backupPath))).toBe(true);

			const manifest = JSON.parse(await Bun.file(backupManifestPath(backupPath)).text());
			expect(manifest).toMatchObject({
				formatVersion: 1,
				sizeBytes: (await stat(backupPath)).size,
				createdAt: backup.createdAt,
				serverVersion: SERVER_VERSION,
			});
			expect(manifest.sha256).toMatch(SHA256_PATTERN);
			expect(manifest.schemaVersion).toMatch(RELEASE_TAG_PATTERN);
			expect((await databaseBackupService.listBackups()).find((item) => item.fileName === backup.fileName)?.manifestStatus).toBe("valid");
		} finally {
			await databaseBackupService.deleteBackup(backup.fileName);
		}
	});
});
