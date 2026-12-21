import { basename, dirname, join } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { SERVER_VERSION } from "@/config/version.constants";
import { registerPreMigrationRepair } from "@/integrations/drizzle-orm/database-migrations.runner";
import { type DatabaseFactory, databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { downloadsPreMigrationRepair } from "@/repositories/downloads/downloads.repository";
import { playlistItemsPreMigrationRepair } from "@/repositories/playlists/playlist-items.repository";
import { DomainError } from "@/utils/errors/domain.errors";
import { createDirectory, type DirectoryEntry, readDirectoryEntries } from "@/utils/filesystem/directory.utils";
import { deleteFile, restrictToOwnerSync } from "@/utils/filesystem/file.utils";
import { createLogger } from "@/utils/logging/logger.utils";

import { hashBackupFile } from "./backup-file-hash.utils";
import { backupManifestPath, readBackupManifestSummary, writeBackupManifest } from "./backup-manifest.utils";
import { databaseMaintenanceService } from "./database-maintenance.service";

const migrationSafetyLog = createLogger("MigrationSafety");
const BACKUPS_PATH_SETTING = "paths.backups";
const BACKUP_RETENTION_SETTING = "system.database.backupRetentionCount";

/**
 * One stored setting read straight from the database: the settings cache is
 * loaded only after the migration this code protects. Reads only the settings
 * table's original columns, so a database from before `last_modified_by`
 * existed still resolves, and a fresh database without the table yet answers
 * `null`.
 */
async function readStoredSetting(factory: DatabaseFactory, key: string): Promise<string | null> {
	try {
		const rows = await factory
			.getClient()
			.select({ key: schema.systemSettings.key, value: schema.systemSettings.value })
			.from(schema.systemSettings);
		const stored = rows.find((row) => row.key === key)?.value;

		return stored && stored.length > 0 ? stored : null;
	} catch {
		return null;
	}
}

/**
 * The pre-migration snapshot must land in the configured backups folder, but
 * the settings cache is loaded only after the migration it protects: read the
 * stored path directly, falling back to the configured default.
 */
async function configuredBackupsDirectory(factory: DatabaseFactory): Promise<string> {
	return (await readStoredSetting(factory, BACKUPS_PATH_SETTING)) ?? serverConfig.paths.backups;
}

/** Snapshot retention follows the stored backup retention, or the boot-time default before settings load. */
async function snapshotRetention(factory: DatabaseFactory): Promise<number> {
	const stored = Number(await readStoredSetting(factory, BACKUP_RETENTION_SETTING));

	return Number.isInteger(stored) && stored > 0 ? stored : serverConfig.database.backupRetentionCount;
}

export interface MigrateWithBackupOptions {
	/** Database to migrate; the configured server database by default. */
	factory?: DatabaseFactory | undefined;
	/** Folder that receives the pre-migration snapshot; the configured backups folder by default. */
	backupsDir?: string | undefined;
}

/** One family of safety snapshots, identified by its file-name prefix. */
interface SnapshotPool {
	prefix: string;
	/** The pending schema migration runs in one transaction right after this snapshot, so it reserves WAL headroom. */
	migrationPending: boolean;
}

const PRE_MIGRATION_SNAPSHOTS: SnapshotPool = { prefix: "pre-migration-", migrationPending: true };
const PRE_DATA_MIGRATION_SNAPSHOTS: SnapshotPool = { prefix: "pre-data-migration-", migrationPending: false };

function snapshotName(prefix: string, now: Date): string {
	return `${prefix}${now.toISOString().replaceAll(":", "-")}.sqlite`;
}

/** Snapshots of one pool, oldest first: their timestamped names sort chronologically. */
async function listSnapshots(dir: string, prefix: string): Promise<string[]> {
	let entries: DirectoryEntry[];
	try {
		entries = await readDirectoryEntries(dir);
	} catch {
		return [];
	}

	return entries
		.filter((entry) => entry.isFile && entry.name.startsWith(prefix) && entry.name.endsWith(".sqlite"))
		.map((entry) => entry.name)
		.toSorted();
}

/**
 * A snapshot from an earlier boot with the same applied migrations. A failed
 * migration leaves the database at that schema state (drizzle runs every
 * pending migration in one transaction), so the copy is still the right safety
 * point and a crash loop must not write another full copy per restart.
 *
 * Reuse is deliberately narrow: only a manifest-backed snapshot of this same
 * server version is considered (a later release can add a data migration
 * without a schema change, and an old snapshot would silently lose every row
 * written since), and its bytes must still match the manifest checksum
 * (bit-rot in a months-old file would otherwise be trusted from size alone).
 */
async function findReusableSnapshot(dir: string, prefix: string, migrationTags: string[]): Promise<string | null> {
	const expectedTags = migrationTags.join("\0");
	for (const name of (await listSnapshots(dir, prefix)).toReversed()) {
		const path = join(dir, name);
		const summary = await readBackupManifestSummary(path);
		if (summary.status !== "valid" || !summary.manifest) continue;
		if (summary.manifest.migrationTags.join("\0") !== expectedTags) continue;
		if (summary.manifest.serverVersion !== SERVER_VERSION) continue;
		const { sha256 } = await hashBackupFile(path);
		if (sha256 !== summary.manifest.sha256) continue;

		return path;
	}

	return null;
}

/**
 * Keeps one snapshot pool under the backup retention count so a repeatedly
 * failing migration cannot fill the disk; the snapshot in use is always kept.
 */
async function pruneSnapshots(dir: string, prefix: string, protectedPath: string, keepCount: number): Promise<void> {
	const snapshots = await listSnapshots(dir, prefix);
	const keep = Math.max(1, keepCount);
	const protectedName = basename(protectedPath);
	for (const name of snapshots.slice(0, Math.max(0, snapshots.length - keep))) {
		if (name === protectedName) continue;
		const path = join(dir, name);
		migrationSafetyLog.info("Removing old database snapshot", { path });
		await Promise.all([deleteFile(path), deleteFile(backupManifestPath(path))]);
	}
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
	migrationPending: boolean,
): Promise<void> {
	await createDirectory(dirname(backupPath));
	// Same owner-only folder the admin backup path enforces: a snapshot is a full database copy.
	restrictToOwnerSync(dirname(backupPath), "directory");
	try {
		await factory.backup(backupPath, { migrationPending });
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

/**
 * The snapshot for a pending migration: reuses a matching one from an earlier
 * boot, otherwise writes one, then caps the pool. Returns the snapshot path.
 */
async function prepareSnapshot(input: {
	factory: DatabaseFactory;
	targetDir: string;
	pool: SnapshotPool;
	createdAt: Date;
	migrationTags: string[];
}): Promise<string> {
	const { factory, targetDir, pool, createdAt, migrationTags } = input;
	await createDirectory(targetDir);
	restrictToOwnerSync(targetDir, "directory");

	const reusable = await findReusableSnapshot(targetDir, pool.prefix, migrationTags);
	let snapshotPath = reusable;
	if (snapshotPath === null) {
		snapshotPath = join(targetDir, snapshotName(pool.prefix, createdAt));
		migrationSafetyLog.info("Creating database snapshot", { path: snapshotPath });
		await writeSnapshotBackup(factory, snapshotPath, createdAt.toISOString(), migrationTags, pool.migrationPending);
		migrationSafetyLog.info("Database snapshot created", { path: snapshotPath });
	} else {
		migrationSafetyLog.info("Reusing an existing database snapshot", { path: snapshotPath });
	}
	await pruneSnapshots(targetDir, pool.prefix, snapshotPath, await snapshotRetention(factory));

	return snapshotPath;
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
	const backupPath = await prepareSnapshot({
		factory,
		targetDir,
		pool: PRE_MIGRATION_SNAPSHOTS,
		createdAt: now,
		migrationTags: tags.slice(0, applied),
	});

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
	const { tags, applied } = factory.getMigrationStatus();

	return await prepareSnapshot({
		factory,
		targetDir,
		pool: PRE_DATA_MIGRATION_SNAPSHOTS,
		createdAt: now,
		migrationTags: tags.slice(0, applied),
	});
}
