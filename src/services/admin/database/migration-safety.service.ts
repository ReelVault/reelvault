import { join } from "node:path";
import { serverConfig } from "@/config/server/server.config";
import { type DatabaseFactory, databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { registerPreMigrationRepair } from "@/integrations/drizzle-orm/database-migrations.runner";
import { downloadsPreMigrationRepair } from "@/repositories/downloads/downloads.repository";
import { playlistItemsPreMigrationRepair } from "@/repositories/playlists/playlist-items.repository";
import { createDirectory } from "@/utils/filesystem/directory.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { writeBackupManifest } from "./backup-manifest.utils";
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
export async function migrateWithBackup({
	factory = databaseFactory,
	backupsDir,
}: MigrateWithBackupOptions = {}): Promise<{ applied: number; backupPath: string | null }> {
	registerPreMigrationRepairs();
	factory.assertSchemaCompatible();

	const { tags, applied } = factory.getMigrationStatus();
	if (tags.length <= applied) return { ...migrate(factory), backupPath: null };

	const targetDir = backupsDir ?? (await configuredBackupsDirectory(factory));
	const now = new Date();
	const backupPath = join(targetDir, preMigrationBackupName(now));
	migrationSafetyLog.info("Creating pre-migration backup", { path: backupPath });
	// awaits: sequential — the folder exists before VACUUM INTO, and the manifest describes the completed snapshot
	await createDirectory(targetDir);
	await factory.backup(backupPath);
	await writeBackupManifest(backupPath, { createdAt: now.toISOString(), migrationTags: tags.slice(0, applied) });
	migrationSafetyLog.info("Pre-migration backup created", { path: backupPath });

	return { ...migrate(factory), backupPath };
}
