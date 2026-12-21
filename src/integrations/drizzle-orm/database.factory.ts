import type { Database } from "bun:sqlite";
import { join } from "node:path";

import { drizzle } from "drizzle-orm/bun-sqlite";

import { env } from "@/config/env.config";
import { errorMessage } from "@/utils/errors/domain.errors";
import { isRecord } from "@/utils/types/type.utils";

import { MIGRATIONS_DIR, MIGRATIONS_TABLE_NAME } from "./constants/migrations.constants";
import { existingInstallationEvidence } from "./database-boot.guard";
import { pageCacheKiBForMemoryKiB, SqliteConnection } from "./database-connection.connection";
import { DatabaseMaintenance, type MaintenanceWorker } from "./database-maintenance.manager";
import { MigrationRunner } from "./database-migrations.runner";
import { WriteCoordinator } from "./database-write.coordinator";
import type { DatabaseTransaction, DatabaseTransactionOptions, DatabaseType } from "./database.types";
import { DatabaseQueryLogger, instrumentSqliteClient } from "./query-logger.logger";
import { relations } from "./relations.schema";
import { recoverPendingRestoreSwap, recoverRequestedRestoreRevert, requestRevertOnOpenFailure } from "./restore-marker.recovery";

export { MIGRATIONS_TABLE_NAME, pageCacheKiBForMemoryKiB };

export interface DatabaseFactoryOptions {
	/**
	 * Counts executed statements so benchmarks/tests can assert query counts.
	 * Off by default; dev mode and `APP_SLOW_QUERY_LOG=true` keep the previous
	 * diagnostic behavior. Never enabled on the production path.
	 */
	queryStats?: boolean | undefined;
	/** Test seam: override detected total RAM (KiB) for pragma sizing. */
	totalMemoryKiB?: number | undefined;
	/** Test seam: override the measured database size (bytes) for mmap sizing. */
	databaseSizeBytes?: number | undefined;
	/** Test seam: free bytes on the volume holding a backup target. */
	readFreeBytes?: ((path: string) => Promise<number>) | undefined;
	/** Test seam: worker running maintenance off the event loop. */
	createMaintenanceWorker?: (() => MaintenanceWorker) | undefined;
}

/**
 * Facade over the database engine's four parts: `SqliteConnection` (the two
 * connections and their pragmas), `WriteCoordinator` (the write lock and
 * transaction context), `MigrationRunner` (schema compatibility, registered
 * pre-migration repairs, migrations) and `DatabaseMaintenance` (statistics,
 * FTS merge, out-of-process backup/checks). Every pre-existing import and
 * call keeps working through this surface.
 */
export class DatabaseFactory {
	public readonly sqlite: SqliteConnection["sqlite"];
	public readonly db: DatabaseType;
	private readonly connection: SqliteConnection;
	private readonly writeCoordinator: WriteCoordinator;
	private readonly maintenance: DatabaseMaintenance;
	private readonly migrationRunner: MigrationRunner;
	private readonly queryLogger: DatabaseQueryLogger;
	/** Set only once both connections have closed, so a failed `shutdown()` can be retried and a successful one is a no-op afterwards. */
	private closed = false;

	constructor(path = join(env.ROOT_DIR, env.DB_FILE_NAME), options: DatabaseFactoryOptions = {}) {
		this.queryLogger = new DatabaseQueryLogger({
			// Dev always logs; production opts in via APP_SLOW_QUERY_LOG=true while
			// diagnosing storage slowness (warn level, ≥100 ms statements only).
			enabled: options.queryStats === true || env.NODE_ENV === "development" || env.APP_SLOW_QUERY_LOG === "true",
			slowThresholdMs: 100,
		});
		this.connection = new SqliteConnection(path, {
			totalMemoryKiB: options.totalMemoryKiB,
			databaseSizeBytes: options.databaseSizeBytes,
		});
		this.sqlite = this.connection.sqlite;
		this.db = drizzle({ client: instrumentSqliteClient(this.sqlite, this.queryLogger), relations, logger: this.queryLogger });
		this.writeCoordinator = new WriteCoordinator({ connection: this.connection, mainClient: this.db, queryLogger: this.queryLogger });
		this.maintenance = new DatabaseMaintenance({
			connection: this.connection,
			writeCoordinator: this.writeCoordinator,
			readFreeBytes: options.readFreeBytes,
			createWorker: options.createMaintenanceWorker,
		});
		this.migrationRunner = new MigrationRunner({ connection: this.connection, db: this.db, maintenance: this.maintenance });
	}

	migrate(migrationsFolder = MIGRATIONS_DIR): { applied: number } {
		return this.migrationRunner.migrate(migrationsFolder);
	}

	/** Incremental planner-statistics refresh after a bulk write; see `DatabaseMaintenance.optimize`. */
	optimize(): void {
		this.maintenance.optimize();
	}

	/** Refreshes planner statistics on both connections; see `DatabaseMaintenance.analyze`. */
	analyze(): void {
		this.maintenance.analyze();
	}

	/** Table-by-table analyze with yields between statements; see `DatabaseMaintenance.analyzeChunked`. */
	async analyzeChunked(): Promise<void> {
		await this.maintenance.analyzeChunked();
	}

	async optimizeFts(options: { force?: boolean } = {}): Promise<boolean> {
		return await this.maintenance.optimizeFts(options);
	}

	/** Exact FTS5 segment counts, one entry per index. Used by the daily gate and diagnostics. */
	readFtsSegmentCounts(): Record<string, number> {
		return this.maintenance.readFtsSegmentCounts();
	}

	/** True when at least one index accumulated enough segments to justify a merge. */
	shouldOptimizeFts(): boolean {
		return this.maintenance.shouldOptimizeFts();
	}

	/** Number of migrations recorded as applied; 0 when the journal does not exist yet. */
	countAppliedMigrations(): number {
		return this.migrationRunner.countAppliedMigrations();
	}

	/** Migration folder names shipped with this build, in the order the migrator applies them. */
	getKnownMigrationTags(migrationsFolder = MIGRATIONS_DIR): string[] {
		return this.migrationRunner.getKnownMigrationTags(migrationsFolder);
	}

	/** Migration tags recorded in the journal, in apply order. Legacy rows without a name carry no tag. */
	getAppliedMigrationTags(): string[] {
		return this.migrationRunner.getAppliedMigrationTags();
	}

	/** Known tags and how many the database has recorded as applied. */
	getMigrationStatus(migrationsFolder = MIGRATIONS_DIR): { tags: string[]; applied: number } {
		return this.migrationRunner.getMigrationStatus(migrationsFolder);
	}

	assertSchemaCompatible(migrationsFolder = MIGRATIONS_DIR): void {
		this.migrationRunner.assertSchemaCompatible(migrationsFolder);
	}

	getClient({ tx }: { tx?: DatabaseTransaction | undefined } = {}): DatabaseTransaction {
		return this.writeCoordinator.getClient({ tx });
	}

	/**
	 * Fail-fast connectivity probe for the health endpoint: one read on the
	 * dedicated probe connection, which is query-only and waits at most the
	 * short probe timeout for a lock. Throws `SQLITE_BUSY` instead of stalling
	 * the event loop for the main connection's 5 s when the database is locked.
	 */
	ping(): "ok" | "read_only" {
		return this.connection.probe();
	}

	/** The probe connection behind `ping()`, exposed like `sqlite` for diagnostics and tests. */
	getProbeClient(): Database {
		return this.connection.getProbeConnection();
	}

	/**
	 * Enables per-statement counting after construction (statement-count audits:
	 * the `query-count` suite). The timing proxy is only wired at construction,
	 * so this counts statements without distorting the measured milliseconds.
	 */
	enableQueryStats(): void {
		this.queryLogger.setEnabled(true);
	}

	/** Statements executed since the last reset (benchmarks/audits only). */
	getQueryStats(): { queryCount: number; slowQueryCount: number } {
		return this.queryLogger.getStats();
	}

	resetQueryStats(): void {
		this.queryLogger.resetStats();
	}

	async transaction<T>(callback: (tx: DatabaseTransaction) => Promise<T>, options: DatabaseTransactionOptions = {}): Promise<T> {
		return await this.writeCoordinator.transaction(callback, options);
	}

	/**
	 * Runs a standalone write under the same in-process lock as transactions.
	 * Reentrant: a nested write (or a write inside a transaction) already owns
	 * the lock and runs inline.
	 */
	async runWrite<T>(write: () => Promise<T>): Promise<T> {
		return await this.writeCoordinator.runWrite(write);
	}

	/**
	 * Runs `VACUUM INTO` in a short-lived child process on its own connection;
	 * see `DatabaseMaintenance.backup`.
	 */
	async backup(targetPath: string, options: { migrationPending?: boolean } = {}): Promise<void> {
		await this.maintenance.backup(targetPath, options);
	}

	/** SQLite's quick consistency check, in a child process; see `DatabaseMaintenance.quickCheck`. */
	async quickCheck(timeoutMs?: number): Promise<string[]> {
		if (timeoutMs === undefined) return await this.maintenance.quickCheck();

		return await this.maintenance.quickCheck(timeoutMs);
	}

	/** Checks an uploaded backup out of process; see `DatabaseMaintenance.verifyBackup`. */
	async verifyBackup(path: string, options: { requireMigrationsJournal?: boolean } = {}): Promise<boolean> {
		return await this.maintenance.verifyBackup(path, options);
	}

	/** Reapply the database-size-aware mmap to both connections after the file grows or is replaced. */
	refreshMmapSize(): void {
		this.connection.refreshMmapSize();
	}

	shutdown() {
		if (this.closed) return;

		// Queued writers reject now instead of waiting out the shutdown timer.
		this.writeCoordinator.close();

		try {
			// SQLite's recommended shutdown hook: refreshes statistics for tables
			// whose data changed enough to make the current stats misleading.
			this.sqlite.run("PRAGMA optimize");
		} catch {
			// Never block shutdown on an optimization failure.
		}

		// Both connections are attempted even when the first close fails; `closed` is set only
		// after both succeed, so a failed shutdown can be retried instead of abandoning one.
		this.connection.closeAll();
		this.closed = true;
	}
}

// A restore swap whose detached helper died with the previous process (container
// restart, crash) is finished before the database file is opened, so the next boot
// starts on the restored bytes instead of reporting the restore failed. This is the
// one async step at module scope: it must precede the connection, hence the top-level
// await rather than a call in a later boot phase.
// awaits: sequential — a pending swap is resolved before the revert decision reads the marker
await recoverPendingRestoreSwap(env.ROOT_DIR, env.DB_FILE_NAME);
// The previous boot consumed the restore marker and then failed on the restored database:
// put the pre-restore safety copy back before the connection opens, once (the request is cleared).
await recoverRequestedRestoreRevert(env.ROOT_DIR, env.DB_FILE_NAME);

/**
 * A missing database file in a directory that already holds ReelVault data is a
 * detached disk or a bad mount, not a fresh install: silently creating an empty
 * database there hides the old data and splits writes across two files. A
 * genuinely empty directory still starts the first-run setup.
 */
async function refuseFreshInstallOverExistingData(dbPath: string): Promise<void> {
	const evidence = await existingInstallationEvidence(dbPath);
	if (evidence.length === 0) return;

	console.error(
		`The database file ${dbPath} is missing, but its directory already contains ReelVault data (${evidence.join(", ")}).\n` +
			"If a disk or network mount is detached, reconnect it before starting.\n" +
			"Otherwise restore a backup with `bun run db:restore <backup.sqlite>`, or move the data directory aside to start a fresh install.",
	);
	process.exit(1);
}

await refuseFreshInstallOverExistingData(join(env.ROOT_DIR, env.DB_FILE_NAME));

/** True for the SQLite open failures an operator can recover from (corrupt file, bad mount, no permission). */
function isDatabaseOpenFailure(error: unknown): boolean {
	if (!isRecord(error)) return false;

	return typeof error.code === "string" && error.code.startsWith("SQLITE_");
}

/**
 * Opens the database, or ends the process with a recovery instruction. The
 * factory opens at import time, before any error handler runs, so a corrupt
 * file or a dead mount used to surface as a raw SQLite stack.
 */
async function createBootDatabaseFactory(): Promise<DatabaseFactory> {
	try {
		return new DatabaseFactory();
	} catch (error) {
		if (!isDatabaseOpenFailure(error)) throw error;
		// An unopenable restored database must not restart-loop: leave the one-shot
		// revert request so the next start swaps the pre-restore backup back.
		await requestRevertOnOpenFailure(env.ROOT_DIR, env.DB_FILE_NAME);
		console.error(
			`The database at ${join(env.ROOT_DIR, env.DB_FILE_NAME)} could not be opened: ${errorMessage(error)}\n` +
				"Restore a backup with `bun run db:restore <backup.sqlite>` (a release runs `./start.sh db:restore <backup.sqlite>`), " +
				"or move the database file aside to start a fresh install.",
		);
		process.exit(1);
	}
}

export const databaseFactory = await createBootDatabaseFactory();
