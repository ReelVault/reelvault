import { join } from "node:path";
import { serverConfig } from "@/config/server/server.config";
import { type DatabaseFactory, databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { createDirectory } from "@/utils/directory.utils";
import { createLogger } from "@/utils/logger.utils";
import { writeBackupManifest } from "./backup-manifest.utils";
import { databaseMaintenanceService } from "./database-maintenance.service";

const migrationSafetyLog = createLogger("MigrationSafety");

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
 * Applies pending migrations only after a manifest-backed backup of the current schema. A database from a newer
 * build is refused before a file is written, and a failed backup leaves the database untouched.
 */
export async function migrateWithBackup({
	factory = databaseFactory,
	backupsDir = serverConfig.paths.backups,
}: MigrateWithBackupOptions = {}): Promise<{ applied: number; backupPath: string | null }> {
	factory.assertSchemaCompatible();

	const { tags, applied } = factory.getMigrationStatus();
	if (tags.length <= applied) return { ...migrate(factory), backupPath: null };

	const now = new Date();
	const backupPath = join(backupsDir, preMigrationBackupName(now));
	migrationSafetyLog.info("Creating pre-migration backup", { path: backupPath });
	// awaits: sequential — the folder exists before VACUUM INTO, and the manifest describes the completed snapshot
	await createDirectory(backupsDir);
	await factory.backup(backupPath);
	await writeBackupManifest(backupPath, { createdAt: now.toISOString(), migrationTags: tags.slice(0, applied) });
	migrationSafetyLog.info("Pre-migration backup created", { path: backupPath });

	return { ...migrate(factory), backupPath };
}
