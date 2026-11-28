import { Database } from "bun:sqlite";
import { resolve } from "node:path";
import { serverConstants } from "@/config/server/server.constants";
import { databaseFactory, MIGRATIONS_TABLE_NAME } from "@/integrations/drizzle-orm/database.factory";

/** Opens a backup read-only; a file that cannot be read yields no answer rather than throwing at the caller. */
function readBackupDatabase<T>(path: string, read: (db: Database) => T): T | null {
	try {
		const db = new Database(path, { readonly: true });
		try {
			return read(db);
		} finally {
			db.close();
		}
	} catch {
		return null;
	}
}

function hasMigrationsJournal(db: Database): boolean {
	return (
		db.query<{ name: string }, [string]>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(MIGRATIONS_TABLE_NAME) !==
		null
	);
}

export const databaseMaintenanceRepository = {
	shutdownIfConfiguredDatabasePath(path: string) {
		if (resolve(path) === resolve(serverConstants.paths.sqlite)) databaseFactory.shutdown();
	},

	backup(targetPath: string): Promise<void> {
		return databaseFactory.backup(targetPath);
	},

	/** SQLite's quick consistency check: a healthy database answers a single `ok` row. */
	async quickCheck(): Promise<string[]> {
		return await databaseFactory.quickCheck();
	},

	/** Migration folders shipped with the server, in the order they apply, and how many the database has recorded as applied. */
	getMigrationStatus(): { tags: string[]; applied: number } {
		return databaseFactory.getMigrationStatus();
	},

	/**
	 * Checks an uploaded backup without touching the live database: it must open, pass SQLite's quick check and carry the
	 * migration journal that every ReelVault database has.
	 */
	verifyBackupFile(path: string): boolean {
		const healthy = readBackupDatabase(path, (db) => {
			const checks = db.query<{ quick_check: string }, []>("PRAGMA quick_check").all();

			return checks.length === 1 && checks[0]?.quick_check === "ok" && hasMigrationsJournal(db);
		});

		return healthy === true;
	},

	/** Migrations recorded inside a backup, or `null` when the file cannot be opened. */
	getBackupMigrationCount(path: string): number | null {
		return readBackupDatabase(path, (db) => {
			// A database that has never been migrated has no journal: zero applied migrations.
			if (!hasMigrationsJournal(db)) return 0;

			const row = db.query<{ count: number }, []>(`SELECT count(*) AS count FROM ${MIGRATIONS_TABLE_NAME}`).get();

			return row && Number.isInteger(row.count) ? row.count : null;
		});
	},

	/** Lets SQLite refresh its planner statistics (`PRAGMA optimize`) on both connections. */
	optimize(): void {
		databaseFactory.optimize();
	},
};
