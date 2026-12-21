import { copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { databaseMaintenanceRepository } from "@/repositories/admin/database-maintenance.repository";
import { backupManifestPath, writeBackupManifest } from "@/services/admin/database/backup-manifest.utils";
import type { BackupReplication } from "@/services/admin/database/backup-targets/backup-targets.types";

export interface TestBackup {
	dir: string;
	replication: BackupReplication;
	cleanup(): Promise<void>;
}

/** A real VACUUM INTO backup with a manifest, so verification sees the SQLite migration journal. */
export async function createTestBackup(): Promise<TestBackup> {
	databaseFactory.migrate();
	const dir = await mkdtemp(join(tmpdir(), "rv-offsite-test-"));
	const fileName = "reelvault_backup_2026-11-29_00-00-00-000.sqlite";
	const filePath = join(dir, fileName);
	// awaits: sequential — the manifest hashes the file the backup just wrote
	await databaseMaintenanceRepository.backup(filePath);
	const manifest = await writeBackupManifest(filePath, { createdAt: new Date("2026-11-29T00:00:00.000Z").toISOString() });

	return { dir, replication: { fileName, filePath, manifest }, cleanup: async () => await rm(dir, { recursive: true, force: true }) };
}

/** Copies a verified backup to another timestamped name; the bytes and manifest stay identical. */
export async function copyTestBackup(source: BackupReplication, dir: string, fileName: string): Promise<void> {
	await Promise.all([
		copyFile(source.filePath, join(dir, fileName)),
		copyFile(backupManifestPath(source.filePath), join(dir, `${fileName}.manifest.json`)),
	]);
}
