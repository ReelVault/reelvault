import { Database } from "bun:sqlite";
import { resolve } from "node:path";

import { getTableColumns, getTableName } from "drizzle-orm";

import { serverConstants } from "@/config/server/server.constants";
import { databaseFactory, MIGRATIONS_TABLE_NAME } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import { migrationsJournalHasNames } from "@/integrations/drizzle-orm/migration-journal.utils";
import { isExpectedFtsTrigger } from "@/integrations/drizzle-orm/query/fts.initializer";
import { DomainError } from "@/utils/errors/domain.errors";

/** Opens a backup read-only; a file that cannot be read yields no answer rather than throwing at the caller. */
export function readBackupDatabase<T>(path: string, read: (db: Database) => T): T | null {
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

/** A structural mapping; the admin service owns validation and normalization. */
export interface StoredPathMapping {
	from: string;
	to: string;
}

/** Row counts small enough to include in a preview without scanning every library file. */
const PREVIEW_TABLES = [schema.libraries, schema.libraryPaths, schema.mediaFiles, schema.metadata, schema.movies, schema.episodes];

const libraryPathsTable = getTableName(schema.libraryPaths);
const libraryPathColumn = getTableColumns(schema.libraryPaths).path.name;
const mediaFilesTable = getTableName(schema.mediaFiles);
const mediaFilePathColumn = getTableColumns(schema.mediaFiles).filePath.name;

/** Other stored absolute paths rewritten alongside library roots and media files. */
const EXTRA_PATH_TARGETS: ReadonlyArray<{ table: string; column: string }> = [
	{ table: getTableName(schema.subtitles), column: getTableColumns(schema.subtitles).filePath.name },
	{ table: getTableName(schema.images), column: getTableColumns(schema.images).localPath.name },
	{ table: getTableName(schema.scanFindings), column: getTableColumns(schema.scanFindings).filePath.name },
	{ table: getTableName(schema.scanBlockedPaths), column: getTableColumns(schema.scanBlockedPaths).path.name },
];

/** Raw SQL is required: these reads run against a standalone backup file, not the live Drizzle connection. */
function tableExists(db: Database, name: string): boolean {
	return db.query<{ name: string }, [string]>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== null;
}

/** SQLite identifiers are double-quoted; an embedded quote is doubled. */
function quoteIdentifier(identifier: string): string {
	return `"${identifier.replaceAll('"', '""')}"`;
}

/** SQLite prefix match with a separator boundary, so `/old/movies` never matches `/old/movies-2`. */
function prefixCondition(column: string): string {
	const quoted = quoteIdentifier(column);

	return `substr(${quoted}, 1, length(?)) = ?
		AND (length(${quoted}) = length(?) OR substr(${quoted}, length(?) + 1, 1) IN ('/', '\\'))`;
}

function prefixParams(root: string): string[] {
	return [root, root, root, root];
}

function readMigrationTags(db: Database): string[] {
	if (!hasMigrationsJournal(db)) return [];
	// A v0 journal predates the `name` column; its rows carry no tag (the
	// migrator upgrades the table when the database next boots).
	if (!migrationsJournalHasNames(db)) return [];

	const rows = db.query<{ name: string }, []>(`SELECT name FROM ${MIGRATIONS_TABLE_NAME} ORDER BY id`).all();

	return rows.map((row) => row.name).filter((name) => typeof name === "string" && name.length > 0);
}

function countPathRemap(db: Database, table: string, column: string, root: string): number {
	const row = db
		.query<{ count: number }, string[]>(`SELECT count(*) AS count FROM ${quoteIdentifier(table)} WHERE ${prefixCondition(column)}`)
		.get(...prefixParams(root));

	return row?.count ?? 0;
}

function rewritePathPrefix(db: Database, table: string, column: string, mapping: StoredPathMapping): number {
	const quotedColumn = quoteIdentifier(column);
	const result = db.run(
		`UPDATE ${quoteIdentifier(table)} SET ${quotedColumn} = ? || substr(${quotedColumn}, length(?) + 1) WHERE ${prefixCondition(column)}`,
		[mapping.to, mapping.from, ...prefixParams(mapping.from)],
	);

	return result.changes;
}

/** Whether a table carries a column; a backup may predate it. */
function columnExists(db: Database, table: string, column: string): boolean {
	return db.query<{ name: string }, [string, string]>("SELECT name FROM pragma_table_info(?) WHERE name = ?").get(table, column) !== null;
}

/**
 * Re-derives the stored folder path after library roots were remapped: it is the
 * min library path per title, so a remap that reorders roots would otherwise
 * silently reorder every foldersFirst page. Skips backups from before the column
 * existed (their migration backfills it) and rows that already agree.
 */
function recomputeStoredFolderPaths(db: Database): void {
	const metadataTable = getTableName(schema.metadata);
	const folderColumn = getTableColumns(schema.metadata).folderPath.name;
	if (!(tableExists(db, metadataTable) && columnExists(db, metadataTable, folderColumn))) return;

	const metadataId = getTableColumns(schema.metadata).id.name;
	const fileMetadataId = getTableColumns(schema.mediaFiles).metadataId.name;
	const fileLibraryId = getTableColumns(schema.mediaFiles).libraryId.name;
	const pathLibraryId = getTableColumns(schema.libraryPaths).libraryId.name;
	const derived = `(SELECT min(${libraryPathsTable}.${libraryPathColumn}) FROM ${mediaFilesTable}
		INNER JOIN ${libraryPathsTable} ON ${libraryPathsTable}.${pathLibraryId} = ${mediaFilesTable}.${fileLibraryId}
		WHERE ${mediaFilesTable}.${fileMetadataId} = ${metadataTable}.${metadataId})`;
	db.run(`UPDATE ${metadataTable} SET ${folderColumn} = ${derived} WHERE ${folderColumn} IS NOT ${derived}`);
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
	 * migration journal that every ReelVault database has. The scan runs in a child process, so a large backup cannot
	 * freeze HTTP, WebSocket or playback; corrupt or unreadable files answer `false`, while a timeout throws
	 * `database.integrity_check_failed`.
	 */
	async verifyBackupFile(path: string, options: { requireMigrationsJournal?: boolean } = {}): Promise<boolean> {
		return await databaseFactory.verifyBackup(path, options);
	},

	/** Migration tags recorded as applied in the live database. */
	getAppliedMigrationTags(): string[] {
		return databaseFactory.getAppliedMigrationTags();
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

	/**
	 * Whether a backup's `sqlite_master` holds only schema object kinds ReelVault
	 * creates: tables, indexes and the known FTS maintenance triggers. Views and
	 * any foreign trigger could execute SQL when the restored database is opened,
	 * so restore refuses them before the swap.
	 */
	isBackupSchemaSafe(path: string): boolean {
		const safe = readBackupDatabase(path, (db) => {
			const rows = db
				.query<{ type: string; name: string; sql: string | null }, []>(
					"SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'",
				)
				.all();
			for (const row of rows) {
				if (row.type === "view") return false;
				if (row.type !== "table" && row.type !== "index" && row.type !== "trigger") return false;
				if (row.type === "trigger" && !isExpectedFtsTrigger(row.name, row.sql)) return false;
			}

			return true;
		});

		return safe === true;
	},

	/** Migration tags recorded inside a backup, in apply order; empty when there is no journal. */
	getBackupMigrationTags(path: string): string[] | null {
		return readBackupDatabase(path, readMigrationTags);
	},

	/** Facts a restore preview needs from a backup, read without touching the live database. */
	inspectBackupContents(
		path: string,
	): { migrationTags: string[]; tableCounts: Array<{ table: string; rows: number }>; libraryRoots: string[] } | null {
		return readBackupDatabase(path, (db) => {
			const migrationTags = readMigrationTags(db);
			const tableCounts = PREVIEW_TABLES.filter((table) => tableExists(db, getTableName(table))).map((table) => {
				const name = getTableName(table);
				const row = db.query<{ count: number }, []>(`SELECT count(*) AS count FROM ${name}`).get();

				return { table: name, rows: row?.count ?? 0 };
			});
			const libraryRoots: string[] = [];
			if (tableExists(db, libraryPathsTable)) {
				const rows = db.query<{ path: string }, []>(`SELECT DISTINCT ${libraryPathColumn} AS path FROM ${libraryPathsTable}`).all();
				libraryRoots.push(...rows.map((row) => row.path));
			}

			return { migrationTags, tableCounts, libraryRoots };
		});
	},

	/** Rows each mapping would rewrite in the backup, without changing any file. */
	countPathRemaps(path: string, mappings: readonly StoredPathMapping[]): { libraryPaths: number; mediaFiles: number } {
		const result = readBackupDatabase(path, (db) => {
			let libraryPaths = 0;
			let mediaFiles = 0;
			for (const mapping of mappings) {
				if (tableExists(db, libraryPathsTable)) libraryPaths += countPathRemap(db, libraryPathsTable, libraryPathColumn, mapping.from);
				if (tableExists(db, mediaFilesTable)) mediaFiles += countPathRemap(db, mediaFilesTable, mediaFilePathColumn, mapping.from);
			}

			return { libraryPaths, mediaFiles };
		});

		return result ?? { libraryPaths: 0, mediaFiles: 0 };
	},

	/** Rewrites path prefixes in a staged copy only, inside one transaction so a collision leaves no partial change. */
	applyPathRemaps(path: string, mappings: readonly StoredPathMapping[]): { libraryPaths: number; mediaFiles: number } {
		let db: Database;
		try {
			db = new Database(path);
		} catch (error) {
			throw new DomainError("internal", "Staged backup could not be opened for path remap", {
				code: "database.restore_remap_failed",
				cause: error,
			});
		}

		try {
			// This is a throwaway copy: a MEMORY rollback journal leaves no 0644 journal file if the process is interrupted.
			db.run("PRAGMA journal_mode = MEMORY");
			return db.transaction(() => {
				let libraryPaths = 0;
				let mediaFiles = 0;
				const ordered = [...mappings].toSorted((a, b) => b.from.length - a.from.length);
				for (const mapping of ordered) {
					if (tableExists(db, libraryPathsTable)) {
						libraryPaths += rewritePathPrefix(db, libraryPathsTable, libraryPathColumn, mapping);
					}
					if (tableExists(db, mediaFilesTable)) {
						mediaFiles += rewritePathPrefix(db, mediaFilesTable, mediaFilePathColumn, mapping);
					}
					for (const target of EXTRA_PATH_TARGETS) {
						if (tableExists(db, target.table) && columnExists(db, target.table, target.column)) {
							rewritePathPrefix(db, target.table, target.column, mapping);
						}
					}
				}
				if (ordered.length > 0) recomputeStoredFolderPaths(db);

				return { libraryPaths, mediaFiles };
			})();
		} catch (error) {
			if (error instanceof DomainError) throw error;

			throw new DomainError("validation", "Path remap collided with an existing path in the backup", {
				code: "database.restore_remap_conflict",
				cause: error,
			});
		} finally {
			db.close();
		}
	},

	/** Lets SQLite refresh its planner statistics (`PRAGMA optimize`) on both connections. */
	optimize(): void {
		databaseFactory.optimize();
	},

	/** Admin-triggered FTS merge: bypasses the daily idle gate because the user asked for it. */
	async optimizeFts(): Promise<void> {
		await databaseFactory.optimizeFts({ force: true });
	},
};
