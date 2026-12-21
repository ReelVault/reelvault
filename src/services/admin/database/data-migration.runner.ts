import { SERVER_VERSION } from "@/config/version.constants";
import { type DatabaseFactory, databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { systemSettingsRepository } from "@/repositories/admin/system-settings.repository";
import { DomainError, toDomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { isNonEmptyString } from "@/utils/types/type.utils";

import type { DataMigration, DataMigrationBatchResult, RunDataMigrationsOptions, RunDataMigrationsResult } from "./data-migration.types";
import { DATA_MIGRATIONS } from "./data-migrations.registry";
import { createPreDataMigrationBackup } from "./migration-safety.service";

/** Rows per batch transaction when a step does not declare its own `batchSize`. */
const DEFAULT_DATA_MIGRATION_BATCH_SIZE = 500;

const dataMigrationLog = createLogger("DataMigration");

/**
 * Internal `system_settings` key (not a defined, admin-facing setting) holding
 * the server version that completed one data migration step. The settings
 * service ignores keys it does not define, so the marker never surfaces in
 * the UI — the same arrangement as the derived-columns backfill marker.
 */
function markerKey(migrationId: string): string {
	return `system.dataMigration.${migrationId}`;
}

function invalidRegistryError(message: string, migrationId: string): DomainError {
	return new DomainError("internal", message, {
		code: "database.data_migration_invalid_registry",
		params: { migrationId },
	});
}

/** A registry with an empty, duplicated or mis-sized step would lose or repeat history silently, so refuse it before any backup or batch runs. */
function assertValidMigrations(migrations: readonly DataMigration[]): void {
	const seen = new Set<string>();
	for (const migration of migrations) {
		if (!isNonEmptyString(migration.id)) throw invalidRegistryError("Data migration id must not be empty", migration.id);
		if (seen.has(migration.id)) throw invalidRegistryError(`Duplicate data migration id: ${migration.id}`, migration.id);
		seen.add(migration.id);
		if (migration.batchSize !== undefined && !(Number.isInteger(migration.batchSize) && migration.batchSize > 0)) {
			throw invalidRegistryError(`Data migration ${migration.id} batchSize must be a positive integer`, migration.id);
		}
	}
}

async function runMigrationBatch(
	migration: DataMigration,
	factory: DatabaseFactory,
	batchIndex: number,
	batchSize: number,
): Promise<DataMigrationBatchResult> {
	let result: DataMigrationBatchResult;
	try {
		result = await factory.transaction(async (tx) => await migration.runBatch(tx, { batchIndex, batchSize }));
	} catch (error) {
		throw new DomainError("internal", `Data migration ${migration.id} failed in batch ${batchIndex}`, {
			code: "database.data_migration_failed",
			params: { migrationId: migration.id, batchIndex },
			cause: error,
		});
	}

	if (result.hasMore && !(result.processed > 0)) {
		throw new DomainError("internal", `Data migration ${migration.id} reported more batches but processed no rows in batch ${batchIndex}`, {
			code: "database.data_migration_failed",
			params: { migrationId: migration.id, batchIndex },
		});
	}

	return result;
}

async function runMigration(migration: DataMigration, factory: DatabaseFactory): Promise<void> {
	const batchSize = migration.batchSize ?? DEFAULT_DATA_MIGRATION_BATCH_SIZE;
	dataMigrationLog.info("Running data migration", { migrationId: migration.id, batchSize });

	let batchIndex = 0;
	let processedRows = 0;
	// Each batch commits in its own transaction before the next starts, so a
	// crash loses at most the in-flight batch and the resume re-copies the
	// rest through the step's idempotent upserts.
	let hasMore = true;
	while (hasMore) {
		const result = await runMigrationBatch(migration, factory, batchIndex, batchSize);
		processedRows += result.processed;
		batchIndex += 1;
		hasMore = result.hasMore;
	}

	try {
		await factory.transaction(async (tx) => {
			await migration.verify(tx);
		});
	} catch (error) {
		throw new DomainError("internal", `Data migration ${migration.id} failed verification`, {
			code: "database.data_migration_verification_failed",
			params: { migrationId: migration.id },
			cause: error,
		});
	}

	await systemSettingsRepository.setMany([{ key: markerKey(migration.id), value: SERVER_VERSION }]);
	dataMigrationLog.info("Data migration completed", { migrationId: migration.id, batches: batchIndex, processedRows });
}

/**
 * Runs every pending data migration step in registry order.
 *
 * A step whose `system.dataMigration.<id>` marker already exists is skipped —
 * the marker's presence means a previous boot completed and verified it, so
 * later server versions never re-copy it. Before the first pending step, one
 * manifest-backed snapshot (the same machinery and format as the
 * pre-migration backup) safeguards the whole pass; a failed backup aborts
 * before any batch runs. Each batch commits in its own transaction, then
 * `verify` must pass before the step's marker is written. Any failure aborts
 * the boot with a `DomainError` and leaves that step's marker unwritten, so
 * the next boot resumes it through its idempotent upserts.
 */
export async function runDataMigrations({
	migrations = DATA_MIGRATIONS,
	factory = databaseFactory,
	backupsDir,
}: RunDataMigrationsOptions = {}): Promise<RunDataMigrationsResult> {
	assertValidMigrations(migrations);

	const pending: DataMigration[] = [];
	const skipped: string[] = [];
	for (const migration of migrations) {
		const marker = await systemSettingsRepository.findByKey(markerKey(migration.id));
		if (isNonEmptyString(marker?.value)) {
			skipped.push(migration.id);
		} else {
			pending.push(migration);
		}
	}

	if (pending.length === 0) return { applied: [], skipped, backupPath: null };

	let backupPath: string;
	try {
		backupPath = await createPreDataMigrationBackup({ factory, backupsDir });
	} catch (error) {
		throw toDomainError(error, "Pre-data-migration backup failed", "database.data_migration_backup_failed");
	}
	dataMigrationLog.info("Pre-data-migration backup created", {
		path: backupPath,
		pendingStepIds: pending.map((migration) => migration.id),
	});

	const applied: string[] = [];
	for (const migration of pending) {
		await runMigration(migration, factory);
		applied.push(migration.id);
	}

	return { applied, skipped, backupPath };
}
