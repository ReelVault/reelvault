import type { Database } from "bun:sqlite";

import { MIGRATIONS_TABLE_NAME } from "./constants/migrations.constants";

/**
 * Whether the migrations journal carries the v1 `name` column. A pre-v1 (v0)
 * journal is `(id, hash, created_at)`: its rows record no migration tag, and
 * drizzle's migrator upgrades the table in place on the next run, so readers
 * must treat it as "no tags" instead of failing on the missing column.
 */
export function migrationsJournalHasNames(db: Database): boolean {
	const columns = db.query<{ name: string }, [string]>("SELECT name FROM pragma_table_info(?)").all(MIGRATIONS_TABLE_NAME);

	return columns.some((column) => column.name === "name");
}
