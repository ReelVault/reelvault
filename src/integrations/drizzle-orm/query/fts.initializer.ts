import type { Database } from "bun:sqlite";

import { DomainError } from "@/utils/errors/domain.errors";
import { isRecord } from "@/utils/types/type.utils";

/**
 * FTS5 objects (virtual tables and triggers) cannot be expressed by Drizzle,
 * and a migration that rebuilds a source table drops its triggers with it.
 * The identifiers below are fixed constants mirroring the frozen FTS
 * migrations, so the raw statements they build carry no caller input. The
 * one deliberate exception is `people_fts`: it is created as an external-
 * content table over `people`, so its duplicate content shadow table never
 * exists; the conversion from the frozen content-carrying form happens here,
 * at boot, not in a migration.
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
	/** Content table for an external-content index, or `null` for a content-carrying one. */
	readonly externalContentTable: string | null;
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
		externalContentTable: null,
	},
	{
		// External content over `people`: no `content_rowid` (the TEXT primary
		// key is not a rowid, so FTS5 would synthesize colliding integer rowids
		// and later throw "missing row"), and the UNINDEXED column is `id`
		// because FTS column names must exist in the content table.
		table: "people_fts",
		sourceTable: "people",
		indexedColumns: ["name", "id"],
		sourceColumns: ["name", "id"],
		updateColumns: ["name"],
		createTableSql:
			"CREATE VIRTUAL TABLE IF NOT EXISTS people_fts USING fts5(name, id UNINDEXED, content = 'people', tokenize = 'unicode61 remove_diacritics 2')",
		externalContentTable: "people",
	},
	{
		table: "metadata_title_trigram",
		sourceTable: "metadata",
		indexedColumns: ["title", "original_title", "metadata_id"],
		sourceColumns: ["title", "original_title", "id"],
		updateColumns: ["title", "original_title"],
		createTableSql:
			"CREATE VIRTUAL TABLE IF NOT EXISTS metadata_title_trigram USING fts5(title, original_title, metadata_id UNINDEXED, tokenize = 'trigram')",
		externalContentTable: null,
	},
];

function triggerNames(index: FtsIndexDefinition): readonly string[] {
	return [`${index.table}_insert`, `${index.table}_delete`, `${index.table}_update`];
}

/** Legacy content-carrying `people_fts` trigger bodies shipped before the external-content conversion. */
const LEGACY_PEOPLE_FTS_TRIGGER_SQL: Readonly<Record<string, string>> = {
	people_fts_insert:
		"CREATE TRIGGER people_fts_insert AFTER INSERT ON people BEGIN INSERT INTO people_fts (rowid, name, person_id) VALUES (new.rowid, new.name, new.id); END",
	people_fts_delete: "CREATE TRIGGER people_fts_delete AFTER DELETE ON people BEGIN DELETE FROM people_fts WHERE rowid = old.rowid; END",
	people_fts_update:
		"CREATE TRIGGER people_fts_update AFTER UPDATE OF name ON people BEGIN DELETE FROM people_fts WHERE rowid = old.rowid; INSERT INTO people_fts (rowid, name, person_id) VALUES (new.rowid, new.name, new.id); END",
};

function normalizedTriggerSql(sql: string): string {
	return normalizedSql(sql).replaceAll("ifnotexists", "");
}

/** Whether `name` + `sql` is exactly one of the known FTS maintenance trigger definitions. */
export function isExpectedFtsTrigger(name: string, sql: string | null): boolean {
	if (sql === null) return false;
	const actual = normalizedTriggerSql(sql);
	for (const index of FTS_INDEXES) {
		if (!triggerNames(index).includes(name)) continue;
		for (const statement of triggerStatements(index)) {
			if (statement.startsWith(`CREATE TRIGGER ${name} `) && normalizedTriggerSql(statement) === actual) return true;
		}
		const legacy = LEGACY_PEOPLE_FTS_TRIGGER_SQL[name];
		if (legacy !== undefined && normalizedTriggerSql(legacy) === actual) return true;
	}

	return false;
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

function normalizedSql(sql: string): string {
	return sql.toLowerCase().replaceAll(/["`\s]/g, "");
}

/**
 * Whether an external-content index already has the current definition: the
 * stored table SQL points `content` at the source table with no
 * `content_rowid`, every FTS column name exists in the source table (the
 * legacy `person_id` column does not), the insert trigger inserts by rowid,
 * and the delete/update triggers use the canonical `'delete'` command. A
 * non-external definition or a legacy `DELETE FROM` trigger leaves orphaned
 * terms in an external index, and a MATCH over them throws; both must be
 * rebuilt here rather than trusted.
 */
function externalIndexIsCurrent(db: Database, index: FtsIndexDefinition): boolean {
	const names = [index.table, ...triggerNames(index)];
	const placeholders = names.map(() => "?").join(", ");
	const rows = db.query(`SELECT name, sql FROM sqlite_master WHERE name IN (${placeholders})`).all(...names);

	const definitions = new Map<string, string>();
	for (const row of rows) {
		if (isRecord(row) && typeof row.name === "string" && typeof row.sql === "string") {
			definitions.set(row.name, normalizedSql(row.sql));
		}
	}

	const tableSql = definitions.get(index.table);
	if (tableSql === undefined) return false;
	if (!tableSql.includes(`content='${index.sourceTable}'`)) return false;
	if (tableSql.includes("content_rowid")) return false;
	for (const column of index.indexedColumns) {
		if (!(tableSql.includes(`(${column}`) || tableSql.includes(`,${column}`))) return false;
	}

	const insertSql = definitions.get(`${index.table}_insert`);
	if (insertSql === undefined || !insertSql.includes(`insertinto${index.table}(rowid,${index.indexedColumns.join(",")})`)) {
		return false;
	}
	for (const name of [`${index.table}_delete`, `${index.table}_update`]) {
		const sql = definitions.get(name);
		if (sql === undefined || !sql.includes("'delete'")) return false;
	}

	return true;
}

/** DROP + CREATE for the three triggers, with the bodies the frozen migrations define (canonical `'delete'` commands for external content). */
function triggerStatements(index: FtsIndexDefinition): string[] {
	const newValues = ["new.rowid", ...index.sourceColumns.map((column) => `new.${column}`)].join(", ");
	const insert = `INSERT INTO ${index.table} (rowid, ${index.indexedColumns.join(", ")}) VALUES (${newValues})`;
	const oldValues = index.sourceColumns.map((column) => `old.${column}`).join(", ");
	let deleteByRowid = `DELETE FROM ${index.table} WHERE rowid = old.rowid`;
	if (index.externalContentTable !== null) {
		deleteByRowid = `INSERT INTO ${index.table} (${index.table}, rowid, ${index.indexedColumns.join(", ")}) VALUES ('delete', old.rowid, ${oldValues})`;
	}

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
	if (index.externalContentTable === null) {
		db.run(index.createTableSql);
		db.run(`DELETE FROM ${index.table}`);
		db.run(
			`INSERT INTO ${index.table} (rowid, ${index.indexedColumns.join(", ")}) SELECT rowid, ${index.sourceColumns.join(", ")} FROM ${index.sourceTable}`,
		);
	} else {
		// Drop first so a legacy content-carrying table (and its duplicate
		// content shadow) is replaced wholesale, then let FTS5 rebuild its
		// index from the content table itself.
		db.run(`DROP TABLE IF EXISTS ${index.table}`);
		db.run(index.createTableSql);
		db.run(`INSERT INTO ${index.table} (${index.table}) VALUES ('rebuild')`);
	}
	for (const statement of triggerStatements(index)) db.run(statement);
}

function repairMissingFtsObjects(db: Database): void {
	const existing = existingObjectNames(db);
	const repairs = indexesNeedingRepair(existing);
	for (const index of FTS_INDEXES) {
		if (index.externalContentTable === null) continue;
		if (!existing.has(index.sourceTable)) continue;
		if (repairs.includes(index)) continue;
		if (!externalIndexIsCurrent(db, index)) repairs.push(index);
	}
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
 * with them the rowid mapping). The external-content index is also converted
 * here when it still has the legacy content-carrying definition or legacy
 * triggers. Orphaned terms can only arise while a maintenance trigger is
 * missing or those definitions mismatch — a row deleted in that window
 * leaves terms a MATCH would throw on — and both cases force the rebuild
 * above, so a MATCH after boot repair never sees an orphan. The happy path
 * is read-only `sqlite_master` lookups and no writes; repairs run in a
 * single transaction.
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
