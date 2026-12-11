import { Database } from "bun:sqlite";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, readdirSync } from "node:fs";
import { readFile, stat, utimes, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { serverConfig } from "@/config/server/server.config";
import { SERVER_VERSION } from "@/config/version.constants";
import { MIGRATIONS_DIR } from "@/integrations/drizzle-orm/constants/migrations.constants";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { mockModuleWithRealExports, restoreModuleMocks } from "../../../../tests/helpers/module-mock.helper";
import { backupManifestPath, readBackupManifestSummary } from "./backup-manifest.utils";
import { databaseBackupService } from "./database-backup.service";

const BACKUP_NAME_PATTERN = /^reelvault_backup_.+\.sqlite$/;
const SHA256_PATTERN = /^[a-f0-9]{64}$/;

/** Migration folder tags shipped with this server, read from the filesystem rather than the manifest under test. */
function shippedTags(): string[] {
	return readdirSync(MIGRATIONS_DIR, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => entry.name);
}

const requireModule = createRequire(import.meta.url);
const realHashBackupFile = (requireModule("@/services/admin/database/backup-file-hash.utils") as typeof import("./backup-file-hash.utils"))
	.hashBackupFile;
let hashCalls = 0;

// The hash is the expensive step the cache exists to avoid. Count it without changing what it computes.
mockModuleWithRealExports("@/services/admin/database/backup-file-hash.utils", {
	hashBackupFile: (path: string) => {
		hashCalls++;

		return realHashBackupFile(path);
	},
});
afterAll(() => restoreModuleMocks());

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
			expect(shippedTags()).toContain(manifest.schemaVersion ?? "");
			expect((await databaseBackupService.listBackups()).find((item) => item.fileName === backup.fileName)?.manifestStatus).toBe("valid");
		} finally {
			await databaseBackupService.deleteBackup(backup.fileName);
		}
	});

	it("reads the latest backup summary without hashing the file", async () => {
		const backup = await databaseBackupService.createBackup();
		const backupPath = join(serverConfig.paths.backups, backup.fileName);
		const hashesAfterCreate = hashCalls;

		try {
			const summary = await databaseBackupService.getLatestBackupSummary();

			expect(summary?.status).toBe("valid");
			expect(hashCalls).toBe(hashesAfterCreate);

			// A size that no longer matches the manifest is still caught without a checksum pass.
			expect((await readBackupManifestSummary(backupPath)).status).toBe("valid");
			await writeFile(backupPath, Buffer.concat([Buffer.from(await readFile(backupPath)), Buffer.from([0])]));
			expect((await readBackupManifestSummary(backupPath)).status).toBe("invalid");
			expect(hashCalls).toBe(hashesAfterCreate);
		} finally {
			await databaseBackupService.deleteBackup(backup.fileName);
		}
	});

	it("reuses one verification for an unchanged backup and re-hashes after a change", async () => {
		const backup = await databaseBackupService.createBackup();
		const backupPath = join(serverConfig.paths.backups, backup.fileName);
		const hashesAfterCreate = hashCalls;

		try {
			await databaseBackupService.listBackups();
			await databaseBackupService.listBackups();
			expect(hashCalls).toBe(hashesAfterCreate);

			const bytes = Buffer.from(await readFile(backupPath));
			bytes[24] = (bytes[24] ?? 0) ^ 0x01;
			const changedAt = new Date(Date.now() + 10_000);
			await writeFile(backupPath, bytes);
			await utimes(backupPath, changedAt, changedAt);

			const listed = (await databaseBackupService.listBackups()).find((item) => item.fileName === backup.fileName);
			expect(listed?.manifestStatus).toBe("invalid");
			expect(hashCalls).toBe(hashesAfterCreate + 1);
		} finally {
			await databaseBackupService.deleteBackup(backup.fileName);
		}
	});
});

describe("DatabaseBackupService manifest checks", () => {
	it("hashes a changed backup once for concurrent listings", async () => {
		const backup = await databaseBackupService.createBackup();
		const backupPath = join(serverConfig.paths.backups, backup.fileName);

		try {
			const bytes = Buffer.from(await readFile(backupPath));
			bytes[24] = (bytes[24] ?? 0) ^ 0x01;
			const changedAt = new Date(Date.now() + 20_000);
			await writeFile(backupPath, bytes);
			await utimes(backupPath, changedAt, changedAt);
			const hashesBefore = hashCalls;

			const listings = await Promise.all([
				databaseBackupService.listBackups(),
				databaseBackupService.listBackups(),
				databaseBackupService.listBackups(),
			]);

			expect(hashCalls - hashesBefore).toBe(1);
			for (const listing of listings) {
				expect(listing.find((item) => item.fileName === backup.fileName)?.manifestStatus).toBe("invalid");
			}
		} finally {
			await databaseBackupService.deleteBackup(backup.fileName);
		}
	});

	it("hashes a new backup twice while it is created, and not again on the listing that follows", async () => {
		const hashesBefore = hashCalls;
		const backup = await databaseBackupService.createBackup();

		try {
			// The manifest write and the verification each read the file once; the verified result is kept for the listing.
			expect(hashCalls - hashesBefore).toBe(2);
			expect((await databaseBackupService.listBackups()).find((item) => item.fileName === backup.fileName)?.manifestStatus).toBe("valid");
			expect(hashCalls - hashesBefore).toBe(2);
		} finally {
			await databaseBackupService.deleteBackup(backup.fileName);
		}
	});
});
