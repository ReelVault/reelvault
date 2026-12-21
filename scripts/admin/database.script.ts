/**
 * Database maintenance from the command line (stop the server first for `vacuum`):
 *
 *   bun run db:migrate                 back up the current schema, then apply pending migrations
 *   bun run db:check                   PRAGMA quick_check — is the file structurally sound?
 *                                      plus denormalization drift (hasPoster, ratingValue,
 *                                      runtimeSeconds, castOrder, titleKey, sortTitleKey,
 *                                      defaultVideoHeight, catalog_metadata_stats,
 *                                      catalog_media_stats),
 *                                      verification of existing backup manifests and a check that
 *                                      the schema is not newer than this build
 *   bun run db:vacuum                  snapshot the file first, rewrite it to reclaim space, then PRAGMA optimize
 *   bun run db:backup [target.sqlite]  integrity check, then a consistent snapshot
 *                                      (default: the server's own backup path - retention-tracked
 *                                      name, manifest, rotation and offsite targets)
 *
 * Both migrate and check refuse a database whose applied migration tags are unknown to this build;
 * neither downgrades or otherwise rewrites such a schema.
 */

import { existsSync } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import { dirname, join } from "node:path";

import { getTableName } from "drizzle-orm";

import { serverConfig } from "@/config/server/server.config";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { findCastOrderDrift } from "@/repositories/catalog/metadata/cast-order.writer";
import { findMetadataStatsDrift } from "@/repositories/catalog/metadata/metadata-stats.repository";
import { findHasPosterDrift } from "@/repositories/catalog/metadata/poster-presence.writer";
import { findRatingValueDrift } from "@/repositories/catalog/metadata/rating-value.writer";
import { findRuntimeSecondsDrift } from "@/repositories/catalog/metadata/runtime-seconds.writer";
import { findSortTitleKeyDrift, findTitleKeyDrift } from "@/repositories/catalog/metadata/sort-key.writer";
import { findDefaultVideoHeightDrift } from "@/repositories/media/media-files/default-video-height.writer";
import { findMediaStatsDrift } from "@/repositories/media/media-stats.repository";
import { inspectBackupManifest, writeBackupManifest } from "@/services/admin/database/backup-manifest.utils";
import { databaseBackupService } from "@/services/admin/database/database-backup.service";
import { migrateWithBackup } from "@/services/admin/database/migration-safety.service";
import { systemSettingsService } from "@/services/admin/settings/system-settings.service";
import { DomainError } from "@/utils/errors/domain.errors";
import { restrictToOwnerSync } from "@/utils/filesystem/file.utils";

import { quickCheckProblems } from "./database-integrity.script";

const [command, target] = process.argv.slice(2);

function assertHealthy(): void {
	const problems = quickCheckProblems();
	if (problems.length > 0) {
		throw new Error(`Integrity check failed:\n${problems.map((line) => `  - ${line}`).join("\n")}`);
	}
}

/** An uninitialized database has no tables to compare; a partially migrated one still gets checked. */
function hasTable(tableName: string): boolean {
	const table = databaseFactory.sqlite
		.query<{ name: string }, [string]>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
		.get(tableName);

	return table !== null;
}

async function assertNoPosterDrift(): Promise<void> {
	const drift = await findHasPosterDrift();
	if (drift.count > 0) {
		throw new Error(`hasPoster drift: ${drift.count} title(s) disagree with metadata_images (e.g. ${drift.ids.join(", ")})`);
	}
}

async function assertNoRatingValueDrift(): Promise<void> {
	const drift = await findRatingValueDrift();
	if (drift.count > 0) {
		throw new Error(`ratingValue drift: ${drift.count} title(s) disagree with metadata_ratings (e.g. ${drift.ids.join(", ")})`);
	}
}

async function assertNoRuntimeSecondsDrift(): Promise<void> {
	const drift = await findRuntimeSecondsDrift();
	if (drift.count > 0) {
		throw new Error(`runtimeSeconds drift: ${drift.count} title(s) disagree with media_files (e.g. ${drift.ids.join(", ")})`);
	}
}

async function assertNoCastOrderDrift(): Promise<void> {
	const drift = await findCastOrderDrift();
	if (drift.count > 0) {
		throw new Error(`castOrder drift: ${drift.count} title(s) disagree with metadata_cast (e.g. ${drift.ids.join(", ")})`);
	}
}

async function assertNoTitleKeyDrift(): Promise<void> {
	const drift = await findTitleKeyDrift();
	if (drift.count > 0) {
		throw new Error(`titleKey drift: ${drift.count} title(s) disagree with title (e.g. ${drift.ids.join(", ")})`);
	}
}

async function assertNoSortTitleKeyDrift(): Promise<void> {
	const drift = await findSortTitleKeyDrift();
	if (drift.count > 0) {
		throw new Error(`sortTitleKey drift: ${drift.count} title(s) disagree with sort_title/title (e.g. ${drift.ids.join(", ")})`);
	}
}

async function assertNoDefaultVideoHeightDrift(): Promise<void> {
	const drift = await findDefaultVideoHeightDrift();
	if (drift.count > 0) {
		throw new Error(
			`defaultVideoHeight drift: ${drift.count} file(s) disagree with media_file_video_streams (e.g. ${drift.ids.join(", ")})`,
		);
	}
}

/** A missing summary is pre-backfill state; a present one must match every live counter. */
async function assertNoMetadataStatsDrift(): Promise<void> {
	const drift = await findMetadataStatsDrift();
	if (drift.count > 0) {
		throw new Error(`metadataStats drift: ${drift.count} counter(s) disagree with metadata (${drift.differences.join("; ")})`);
	}
}

/** A missing summary is pre-backfill state; a present one must match every live counter. */
async function assertNoMediaStatsDrift(): Promise<void> {
	const drift = await findMediaStatsDrift();
	if (drift.count > 0) {
		throw new Error(`mediaStats drift: ${drift.count} counter(s) disagree with media_files (${drift.differences.join("; ")})`);
	}
}

/** Legacy backups pass; a manifest that no longer describes its backup is reported by name. */
async function assertBackupManifests(): Promise<void> {
	if (!existsSync(serverConfig.paths.backups)) return;

	const names = (await readdir(serverConfig.paths.backups)).filter((name) => name.endsWith(".sqlite"));
	const invalid: string[] = [];
	for (const name of names) {
		const inspection = await inspectBackupManifest(join(serverConfig.paths.backups, name));
		if (inspection.status === "invalid") invalid.push(`${name} (${inspection.reason ?? "unknown_reason"})`);
	}
	if (invalid.length > 0) throw new Error(`Invalid backup manifest(s): ${invalid.join(", ")}`);
}

try {
	switch (command ?? "") {
		case "migrate": {
			const { applied, backupPath } = await migrateWithBackup();
			console.log(`Database migrated (${applied} migrations applied in total).`);
			if (backupPath) console.log(`Pre-migration backup: ${backupPath}`);
			break;
		}
		case "check":
			// Refuses before any check touches tables a newer schema may have changed.
			databaseFactory.assertSchemaCompatible();
			assertHealthy();
			if (hasTable(getTableName(schema.metadata))) {
				await assertNoPosterDrift();
				await assertNoRatingValueDrift();
				await assertNoRuntimeSecondsDrift();
				await assertNoCastOrderDrift();
				await assertNoTitleKeyDrift();
				await assertNoSortTitleKeyDrift();
				if (hasTable(getTableName(schema.mediaFiles))) await assertNoDefaultVideoHeightDrift();
				if (hasTable(getTableName(schema.catalogMetadataStats))) {
					// awaits: sequential — the summary check reads the table only after the live checks finish
					await assertNoMetadataStatsDrift();
				}
				if (hasTable(getTableName(schema.catalogMediaStats))) {
					// awaits: sequential — the summary check reads the table only after the live checks finish
					await assertNoMediaStatsDrift();
				}
			}
			// awaits: sequential — the backups verdict is reported only after the live checks finish
			await assertBackupManifests();
			console.log("Database integrity check passed.");
			break;
		case "vacuum": {
			assertHealthy();
			const timestamp = new Date().toISOString().replaceAll(":", "-");
			const snapshotPath = join(serverConfig.paths.backups, `reelvault_backup_pre-vacuum-${timestamp}.sqlite`);
			await mkdir(dirname(snapshotPath), { recursive: true });
			restrictToOwnerSync(dirname(snapshotPath), "directory");
			// awaits: sequential — the snapshot must be complete before VACUUM rewrites the live file
			await databaseFactory.backup(snapshotPath);
			restrictToOwnerSync(snapshotPath);
			await writeBackupManifest(snapshotPath);
			console.log(`Pre-vacuum backup: ${snapshotPath}`);
			databaseFactory.sqlite.run("VACUUM");
			databaseFactory.sqlite.run("PRAGMA optimize");
			console.log("Database vacuumed.");
			break;
		}
		case "backup": {
			assertHealthy();
			// No target: the server's own backup path, so the file gets the
			// retention-tracked name, owner-only modes, a manifest, offsite
			// replication and rotation exactly like an automatic backup.
			if (target === undefined) {
				// The stored settings decide the backups folder and the offsite
				// targets; without this load both are only definition defaults.
				await systemSettingsService.init();
				const backup = await databaseBackupService.createBackup();
				console.log(`Backup written to ${backup.filePath}`);
				break;
			}
			await mkdir(dirname(target), { recursive: true });
			restrictToOwnerSync(dirname(target), "directory");
			// awaits: sequential — the manifest describes the completed snapshot
			await databaseFactory.backup(target);
			restrictToOwnerSync(target);
			await writeBackupManifest(target);
			console.log(`Backup written to ${target}`);
			break;
		}
		default:
			console.error("Usage: database <migrate | check | vacuum | backup [target.sqlite]>");
			process.exitCode = 1;
	}
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	if (error instanceof DomainError && error.code === "database.schema_newer") {
		console.error("The database was migrated by a newer server build. Run that version, or restore a backup from the backups folder.");
	}
	process.exitCode = 1;
} finally {
	databaseFactory.shutdown();
}
