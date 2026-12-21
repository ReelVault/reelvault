import { dirname, join } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { registerPreMigrationRepair } from "@/integrations/drizzle-orm/database-migrations.runner";
import { type DatabaseFactory, databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { downloadsPreMigrationRepair } from "@/repositories/downloads/downloads.repository";
import { playlistItemsPreMigrationRepair } from "@/repositories/playlists/playlist-items.repository";
import { DomainError } from "@/utils/errors/domain.errors";
import { createDirectory } from "@/utils/filesystem/directory.utils";
import { deleteFile, restrictToOwnerSync } from "@/utils/filesystem/file.utils";
import { createLogger } from "@/utils/logging/logger.utils";

import { backupManifestPath, writeBackupManifest } from "./backup-manifest.utils";
import { databaseMaintenanceService } from "./database-maintenance.service";

const migrationSafetyLog = createLogger("MigrationSafety");
const BACKUPS_PATH_SETTING = "paths.backups";

/**
 * The pre-migration snapshot must land in the configured backups folder, but
 * the settings cache is loaded only after the migration it protects. Read only
 * the settings table's original columns: a database from before
 * `last_modified_by` existed must still resolve its stored path, and a fresh
 * database without the table yet falls back to the default.
 */
async function configuredBackupsDirectory(factory: DatabaseFactory): Promise<string> {
	try {
		const rows = await factory
			.getClient()
			.select({ key: schema.systemSettings.key, value: schema.systemSettings.value })
			.from(schema.systemSettings);
		const stored = rows.find((row) => row.key === BACKUPS_PATH_SETTING)?.value;

		return stored && stored.length > 0 ? stored : serverConfig.paths.backups;
	} catch {
		return serverConfig.paths.backups;
	}
}

export interface MigrateWithBackupOptions {
	/** Database to migrate; the configured server database by default. */
	factory?: DatabaseFactory | undefined;
	/** Folder that receives the pre-migration snapshot; the configured backups folder by default. */
	backupsDir?: string | undefined;
}

function preMigrationBackupName(now: Date): string {
	return `pre-migration-${now.toISOString().replaceAll(":", "-")}.sqlite`;
}

function preDataMigrationBackupName(now: Date): string {
	return `pre-data-migration-${now.toISOString().replaceAll(":", "-")}.sqlite`;
}

/**
 * Writes one snapshot, checks SQLite reads it cleanly and writes its manifest; a failed
 * backup or check removes the partial file so no unverified snapshot can be restored.
 */
async function writeSnapshotBackup(
	factory: DatabaseFactory,
	backupPath: string,
	createdAt: string,
	migrationTags: string[],
): Promise<void> {
	await createDirectory(dirname(backupPath));
	// Same owner-only folder the admin backup path enforces: a snapshot is a full database copy.
	restrictToOwnerSync(dirname(backupPath), "directory");
	try {
		await factory.backup(backupPath);
		if (!(await factory.verifyBackup(backupPath, { requireMigrationsJournal: false }))) {
			throw new DomainError("internal", "Pre-migration snapshot failed the SQLite quick check", {
				code: "database.backup_failed",
				params: { check: "quick_check" },
			});
		}
		await writeBackupManifest(backupPath, { createdAt, migrationTags });
	} catch (error) {
		await Promise.all([deleteFile(backupPath), deleteFile(`${backupPath}-journal`), deleteFile(backupManifestPath(backupPath))]);
		throw error;
	}
}

function migrate(factory: DatabaseFactory): { applied: number } {
	const result = factory.migrate();
	databaseMaintenanceService.invalidateIntegrityCache();

	return result;
}

/**
 * Registers the domain-owned pre-migration data repairs (playlist items,
 * downloads) with the migration runner. Idempotent by repair id, so boot
 * and the test preload may both call it. `migrateWithBackup` calls it before
 * every migration; direct `factory.migrate()` callers (tests) register at
 * preload instead.
 */
export function registerPreMigrationRepairs(): void {
	registerPreMigrationRepair(playlistItemsPreMigrationRepair);
	registerPreMigrationRepair(downloadsPreMigrationRepair);
}

/**
 * Applies pending migrations only after a manifest-backed backup of the current schema. A database from a newer
 * build is refused before a file is written, and a failed backup leaves the database untouched.
 */
export async function migrateWithBackup({ factory = databaseFactory, backupsDir }: MigrateWithBackupOptions = {}): Promise<{
	applied: number;
	backupPath: string | null;
}> {
	registerPreMigrationRepairs();
	factory.assertSchemaCompatible();

	const { tags, applied } = factory.getMigrationStatus();
	if (tags.length <= applied) return { ...migrate(factory), backupPath: null };

	const targetDir = backupsDir ?? (await configuredBackupsDirectory(factory));
	const now = new Date();
	const backupPath = join(targetDir, preMigrationBackupName(now));
	migrationSafetyLog.info("Creating pre-migration backup", { path: backupPath });
	await writeSnapshotBackup(factory, backupPath, now.toISOString(), tags.slice(0, applied));
	migrationSafetyLog.info("Pre-migration backup created", { path: backupPath });

	return { ...migrate(factory), backupPath };
}

/**
 * Takes the same manifest-backed snapshot as the pre-migration backup, before
 * data migrations copy rows between tables. Callers must run no batch when
 * this rejects: the snapshot is the safeguard a failed or partial copy is
 * restored from, so a failed backup leaves the database untouched.
 */
export async function createPreDataMigrationBackup({
	factory = databaseFactory,
	backupsDir,
}: MigrateWithBackupOptions = {}): Promise<string> {
	const targetDir = backupsDir ?? (await configuredBackupsDirectory(factory));
	const now = new Date();
	const backupPath = join(targetDir, preDataMigrationBackupName(now));
	migrationSafetyLog.info("Creating pre-data-migration backup", { path: backupPath });
	const { tags, applied } = factory.getMigrationStatus();
	await writeSnapshotBackup(factory, backupPath, now.toISOString(), tags.slice(0, applied));
	migrationSafetyLog.info("Pre-data-migration backup created", { path: backupPath });

	return backupPath;
}
