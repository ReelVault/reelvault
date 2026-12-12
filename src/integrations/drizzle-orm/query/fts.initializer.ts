import type { Database } from "bun:sqlite";
import { DomainError } from "@/utils/errors/domain.errors";
import { isRecord } from "@/utils/types/type.utils";

/**
 * FTS5 objects (virtual tables and triggers) cannot be expressed by Drizzle,
 * and a migration that rebuilds a source table drops its triggers with it.
 * The identifiers below are fixed constants mirroring the frozen FTS
 * migrations, so the raw statements they build carry no caller input.
 */
interface FtsIndexDefinition {
	readonly table: string;
	readonly sourceTable: string;
	/** FTS columns in storage order, excluding `rowid`. */
	readonly indexedColumns: readonly string[];
	/** Source column feeding each indexed column, in the same order. */
	readonly sourceColumns: readonly string[];
	readonly updateColumns: readonly string[];
	readonly createTableSql: string;
}

const FTS_INDEXES: readonly FtsIndexDefinition[] = [
	{
		table: "metadata_fts",
		sourceTable: "metadata",
		indexedColumns: ["title", "original_title", "metadata_id"],
		sourceColumns: ["title", "original_title", "id"],
		updateColumns: ["title", "original_title"],
		createTableSql:
			"CREATE VIRTUAL TABLE IF NOT EXISTS metadata_fts USING fts5(title, original_title, metadata_id UNINDEXED, tokenize = 'unicode61 remove_diacritics 2')",
	},
	{
		table: "people_fts",
		sourceTable: "people",
		indexedColumns: ["name", "person_id"],
		sourceColumns: ["name", "id"],
		updateColumns: ["name"],
		createTableSql:
			"CREATE VIRTUAL TABLE IF NOT EXISTS people_fts USING fts5(name, person_id UNINDEXED, tokenize = 'unicode61 remove_diacritics 2')",
	},
	{
		table: "metadata_title_trigram",
		sourceTable: "metadata",
		indexedColumns: ["title", "original_title", "metadata_id"],
		sourceColumns: ["title", "original_title", "id"],
		updateColumns: ["title", "original_title"],
		createTableSql:
			"CREATE VIRTUAL TABLE IF NOT EXISTS metadata_title_trigram USING fts5(title, original_title, metadata_id UNINDEXED, tokenize = 'trigram')",
	},
];

function triggerNames(index: FtsIndexDefinition): readonly string[] {
	return [`${index.table}_insert`, `${index.table}_delete`, `${index.table}_update`];
}

/** Names of every source table, FTS table and trigger present in `sqlite_master`. */
function existingObjectNames(db: Database): Set<string> {
	const wanted = new Set<string>();
	for (const index of FTS_INDEXES) {
		wanted.add(index.sourceTable);
		wanted.add(index.table);
		for (const name of triggerNames(index)) wanted.add(name);
	}

	const placeholders = [...wanted].map(() => "?").join(", ");
	const rows = db.query(`SELECT name FROM sqlite_master WHERE name IN (${placeholders})`).all(...wanted);

	const existing = new Set<string>();
	for (const row of rows) {
		if (isRecord(row) && typeof row.name === "string") existing.add(row.name);
	}

	return existing;
}

/** Indexes whose source table exists but whose FTS table or any trigger is missing. */
function indexesNeedingRepair(existing: ReadonlySet<string>): FtsIndexDefinition[] {
	const repairs: FtsIndexDefinition[] = [];
	for (const index of FTS_INDEXES) {
		if (!existing.has(index.sourceTable)) continue;
		if (existing.has(index.table) && triggerNames(index).every((name) => existing.has(name))) continue;

		repairs.push(index);
	}

	return repairs;
}

/** DROP + CREATE for the three triggers, with the bodies the frozen migrations define. */
function triggerStatements(index: FtsIndexDefinition): string[] {
	const newValues = ["new.rowid", ...index.sourceColumns.map((column) => `new.${column}`)].join(", ");
	const insert = `INSERT INTO ${index.table} (rowid, ${index.indexedColumns.join(", ")}) VALUES (${newValues})`;
	const deleteByRowid = `DELETE FROM ${index.table} WHERE rowid = old.rowid`;

	return [
		`DROP TRIGGER IF EXISTS ${index.table}_insert`,
		`CREATE TRIGGER ${index.table}_insert AFTER INSERT ON ${index.sourceTable} BEGIN ${insert}; END`,
		`DROP TRIGGER IF EXISTS ${index.table}_delete`,
		`CREATE TRIGGER ${index.table}_delete AFTER DELETE ON ${index.sourceTable} BEGIN ${deleteByRowid}; END`,
		`DROP TRIGGER IF EXISTS ${index.table}_update`,
		`CREATE TRIGGER ${index.table}_update AFTER UPDATE OF ${index.updateColumns.join(", ")} ON ${index.sourceTable} BEGIN ${deleteByRowid}; ${insert}; END`,
	];
}

function rebuildFtsIndex(db: Database, index: FtsIndexDefinition): void {
	db.run(index.createTableSql);
	db.run(`DELETE FROM ${index.table}`);
	db.run(
		`INSERT INTO ${index.table} (rowid, ${index.indexedColumns.join(", ")}) SELECT rowid, ${index.sourceColumns.join(", ")} FROM ${index.sourceTable}`,
	);
	for (const statement of triggerStatements(index)) db.run(statement);
}

function repairMissingFtsObjects(db: Database): void {
	const repairs = indexesNeedingRepair(existingObjectNames(db));
	if (repairs.length === 0) return;

	let ownTransaction = false;
	if (!db.inTransaction) {
		db.run("BEGIN IMMEDIATE");
		ownTransaction = true;
	}
	try {
		for (const index of repairs) rebuildFtsIndex(db, index);
		if (ownTransaction) db.run("COMMIT");
	} catch (error) {
		if (ownTransaction && db.inTransaction) {
			try {
				db.run("ROLLBACK");
			} catch {
				// The transaction may already have rolled back.
			}
		}

		throw error;
	}
}

/**
 * Ensures every FTS table and trigger exists, rebuilding index content from
 * its source table when a table-rebuild migration dropped the triggers (and
 * with them the rowid mapping). The happy path is one `sqlite_master` lookup
 * and no writes; repairs run in a single transaction.
 */
export function ensureFtsObjects(db: Database): void {
	try {
		repairMissingFtsObjects(db);
	} catch (error) {
		throw new DomainError("internal", "Failed to ensure FTS objects", {
			cause: error,
			code: "database.fts_initialization_failed",
		});
	}
}
