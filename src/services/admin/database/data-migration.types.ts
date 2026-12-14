import type { DatabaseFactory } from "@/integrations/drizzle-orm/database.factory";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";

/** One batch-sized slice of a data migration, as handed to `runBatch`. */
export interface DataMigrationBatchContext {
	/** Zero-based index of this batch within the current boot attempt; it restarts at 0 on a resume, so it is not a durable cursor. */
	batchIndex: number;
	/** Rows to read/copy in this batch (the step's `batchSize`, or the runner default). */
	batchSize: number;
}

/** What one `runBatch` call did, so the runner knows whether another batch follows. */
export interface DataMigrationBatchResult {
	/** Source rows copied by this batch. Reporting more batches with zero processed rows aborts the boot instead of looping forever. */
	processed: number;
	/** True when the source may still hold rows this step has not copied. */
	hasMore: boolean;
}

/**
 * One copy-only data migration step. Steps run once, in registry order, at boot
 * after the schema migrations and before any service reads the new tables, so
 * an upgrade copies the old data into the new tables instead of losing it.
 *
 * Contract for every step:
 *
 * - `id` is stable and immutable: it names the completion marker
 *   (`system.dataMigration.<id>` in `system_settings`), so renaming an id or
 *   changing what it copies re-runs nothing and verifies against the wrong
 *   history. A changed copy is a new step with a new id.
 * - Copy only: `runBatch` reads the old tables and upserts into the new ones;
 *   it never deletes or rewrites source rows. Writes must be idempotent
 *   (upsert / `onConflictDoNothing`), because a crash mid-step leaves the
 *   marker unwritten and the next boot runs the step again from batch 0.
 * - `runBatch` receives the batch transaction: every read and write of the
 *   batch goes through it, so a failed batch rolls back as a unit while
 *   earlier batches stay committed. Select the next rows deterministically
 *   for `batchIndex`/`batchSize` (an offset over a stable order, or the rows
 *   not yet present in the target); on a resume the already-copied rows are
 *   simply upserted again. Return `processed` as the rows copied and
 *   `hasMore` only while uncopied rows may remain.
 * - `verify` runs once after the last batch, in its own transaction, and must
 *   throw when the target does not faithfully hold the source — row counts
 *   source vs target and no duplicated target rows are the expected checks.
 *   Only a passing `verify` lets the runner write the completion marker.
 */
export interface DataMigration {
	/** Stable, immutable identifier; also the completion marker's key suffix. */
	readonly id: string;
	/** Rows per batch transaction; the runner default applies when omitted. */
	readonly batchSize?: number | undefined;
	/** Copies one batch inside `tx`; see the contract above. */
	runBatch(tx: DatabaseTransaction, batch: DataMigrationBatchContext): Promise<DataMigrationBatchResult>;
	/** Throws when the copied target does not match the source; see the contract above. */
	verify(tx: DatabaseTransaction): Promise<void>;
}

/** Dependencies and seams for `runDataMigrations`; production passes none of them. */
export interface RunDataMigrationsOptions {
	/** Steps to run, in order; the registered `DATA_MIGRATIONS` by default. */
	migrations?: readonly DataMigration[] | undefined;
	/** Database whose transactions run the batches and whose backup safeguards them. */
	factory?: DatabaseFactory | undefined;
	/** Folder that receives the pre-data-migration backup; the configured backups folder by default. */
	backupsDir?: string | undefined;
}

/** Outcome of one `runDataMigrations` boot pass. */
export interface RunDataMigrationsResult {
	/** Ids of steps completed by this pass, in registry order. */
	applied: string[];
	/** Ids of steps whose completion marker already existed, in registry order. */
	skipped: string[];
	/** The pre-data-migration backup taken before the first pending step, or `null` when nothing was pending. */
	backupPath: string | null;
}
