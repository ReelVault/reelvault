// blocks: ok-file — lists the migrations folder once at start-up
import type { Database } from "bun:sqlite";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { migrate as runMigrations } from "drizzle-orm/bun-sqlite/migrator";

import { DomainError } from "@/utils/errors/domain.errors";
import { isRecord } from "@/utils/types/type.utils";

import { MIGRATIONS_DIR, MIGRATIONS_TABLE_NAME, PRE_MIGRATION_REPAIRS_TABLE_NAME } from "./constants/migrations.constants";
import type { SqliteConnection } from "./database-connection.connection";
import type { DatabaseMaintenance } from "./database-maintenance.manager";
import type { DatabaseType } from "./database.types";
import { migrationsJournalHasNames } from "./migration-journal.utils";
import { ensureFtsObjects } from "./query/fts.initializer";

/**
 * A data repair that must run before the pending migrations can apply, owned
 * by the repository of the domain it touches. `shouldRun` decides from the
 * live database whether the repair is still needed; `run` performs it. The
 * runner executes each registered repair at most once per database: the id
 * is recorded in `__pre_migration_repairs` when it runs.
 */
export interface PreMigrationRepair {
	id: string;
	shouldRun: (db: Database) => boolean;
	run: (db: Database) => void;
}

const registeredPreMigrationRepairs: PreMigrationRepair[] = [];

/**
 * Registers a domain-owned pre-migration repair with every migration runner
 * in this process. Registration is idempotent by id, so the composition
 * roots (boot, tests) may call it more than once.
 */
export function registerPreMigrationRepair(repair: PreMigrationRepair): void {
	if (registeredPreMigrationRepairs.some((registered) => registered.id === repair.id)) return;

	registeredPreMigrationRepairs.push(repair);
}

export interface MigrationRunnerDependencies {
	connection: SqliteConnection;
	db: DatabaseType;
	maintenance: DatabaseMaintenance;
}

/**
 * Applies the shipped migrations to the main connection: refuses a database
 * from a newer build, runs the registered pre-migration data repairs,
 * migrates with foreign keys off, restores the FTS objects a table-rebuild
 * migration may have dropped, then refreshes planner statistics.
 */
export class MigrationRunner {
	private readonly connection: SqliteConnection;
	private readonly db: DatabaseType;
	private readonly maintenance: DatabaseMaintenance;

	constructor(dependencies: MigrationRunnerDependencies) {
		this.connection = dependencies.connection;
		this.db = dependencies.db;
		this.maintenance = dependencies.maintenance;
	}

	/**
	 * Applies every pending migration from `src/integrations/drizzle-orm/migrations`. Drizzle
	 * records applied migrations in `__drizzle_migrations`, so this is
	 * idempotent and safe to call on every boot. Must run before any repository
	 * touches the schema (the server calls it first in `setupServer`).
	 *
	 * Returns the total number of migrations recorded as applied.
	 */
	migrate(migrationsFolder = MIGRATIONS_DIR): { applied: number } {
		if (!existsSync(migrationsFolder)) {
			throw new DomainError("internal", `Migrations directory not found: ${migrationsFolder}`, {
				code: "database.migrations_folder_missing",
			});
		}
		this.assertSchemaCompatible(migrationsFolder);

		// `PRAGMA foreign_keys` is a no-op inside a transaction, and the migrator wraps all pending migrations in one.
		// It must be off before the migrator starts: a migration that rebuilds a parent table would otherwise
		// cascade-delete the rows of its children when the old table is dropped.
		this.connection.sqlite.run("PRAGMA foreign_keys = OFF");
		try {
			this.runRegisteredPreMigrationRepairs();
			runMigrations(this.db, { migrationsFolder });
			// A migration that rebuilds a source table drops its FTS triggers with it; restore them here.
			ensureFtsObjects(this.connection.sqlite);
		} finally {
			this.connection.sqlite.run("PRAGMA foreign_keys = ON");
		}
		// A freshly migrated database can be much larger than the file we opened;
		// mmap_size is per connection, so refresh both without requiring a restart.
		this.connection.refreshMmapSize();
		this.maintenance.analyzeIfStatisticsMissing();
		// Cheap stats refresh after schema/index changes; a no-op when the planner
		// already has what it needs.
		this.connection.sqlite.run("PRAGMA optimize");

		return { applied: this.countAppliedMigrations() };
	}

	/** Number of migrations recorded as applied; 0 when the journal does not exist yet. */
	countAppliedMigrations(): number {
		if (!this.hasMigrationsJournal()) return 0;

		const row: unknown = this.connection.sqlite.query(`SELECT count(*) AS count FROM ${MIGRATIONS_TABLE_NAME}`).get();
		if (!isRecord(row) || typeof row.count !== "number") return 0;

		return row.count;
	}

	/** Migration folder names shipped with this build, in the order the migrator applies them. */
	getKnownMigrationTags(migrationsFolder = MIGRATIONS_DIR): string[] {
		return readdirSync(migrationsFolder, { withFileTypes: true })
			.filter((entry) => entry.isDirectory() && existsSync(join(migrationsFolder, entry.name, "migration.sql")))
			.map((entry) => entry.name)
			.toSorted();
	}

	/** Migration tags recorded in the journal, in apply order. Legacy rows without a name carry no tag. */
	getAppliedMigrationTags(): string[] {
		if (!this.hasMigrationsJournal()) return [];
		// A v0 journal predates the `name` column; drizzle upgrades it on the next
		// migrate(), so the boot pre-checks read no tags instead of failing.
		if (!migrationsJournalHasNames(this.connection.sqlite)) return [];

		const rows: unknown = this.connection.sqlite.query(`SELECT name FROM ${MIGRATIONS_TABLE_NAME} ORDER BY id`).all();
		if (!Array.isArray(rows)) return [];

		const tags: string[] = [];
		for (const row of rows) {
			if (isRecord(row) && typeof row.name === "string" && row.name.length > 0) tags.push(row.name);
		}

		return tags;
	}

	/** Known tags and how many the database has recorded as applied. */
	getMigrationStatus(migrationsFolder = MIGRATIONS_DIR): { tags: string[]; applied: number } {
		return { tags: this.getKnownMigrationTags(migrationsFolder), applied: this.countAppliedMigrations() };
	}

	/**
	 * A database may carry migrations from a newer build. Drizzle ignores those journal rows and would run older
	 * migrations on top of a newer schema, so refuse before changing anything.
	 */
	assertSchemaCompatible(migrationsFolder = MIGRATIONS_DIR): void {
		const known = new Set(this.getKnownMigrationTags(migrationsFolder));
		const unknownTags = this.getAppliedMigrationTags().filter((tag) => !known.has(tag));
		if (unknownTags.length === 0) return;

		throw new DomainError("internal", `Database schema is newer than this build: unknown migration tags ${unknownTags.join(", ")}`, {
			code: "database.schema_newer",
			params: { unknownTags: unknownTags.join(", "), unknownTagCount: unknownTags.length },
			details: { unknownTags },
		});
	}

	private hasMigrationsJournal(): boolean {
		return (
			this.connection.sqlite.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(MIGRATIONS_TABLE_NAME) !== null
		);
	}

	/**
	 * Runs every registered repair the database has not recorded yet and
	 * whose `shouldRun` accepts it, in registration order, recording each
	 * repair's id as it completes. A repair whose id is already recorded
	 * never runs again on this database.
	 */
	private runRegisteredPreMigrationRepairs(): void {
		for (const repair of registeredPreMigrationRepairs) {
			if (this.hasRecordedRepair(repair.id)) continue;
			if (!repair.shouldRun(this.connection.sqlite)) continue;

			repair.run(this.connection.sqlite);
			this.recordRepair(repair.id);
		}
	}

	private hasRecordedRepair(id: string): boolean {
		const table = this.connection.sqlite
			.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
			.get(PRE_MIGRATION_REPAIRS_TABLE_NAME);
		if (table === null) return false;

		return this.connection.sqlite.query(`SELECT 1 FROM ${PRE_MIGRATION_REPAIRS_TABLE_NAME} WHERE id = ?`).get(id) !== null;
	}

	private recordRepair(id: string): void {
		this.connection.sqlite.run(`CREATE TABLE IF NOT EXISTS ${PRE_MIGRATION_REPAIRS_TABLE_NAME} (id TEXT PRIMARY KEY)`);
		this.connection.sqlite.run(`INSERT OR IGNORE INTO ${PRE_MIGRATION_REPAIRS_TABLE_NAME} (id) VALUES (?)`, [id]);
	}
}
