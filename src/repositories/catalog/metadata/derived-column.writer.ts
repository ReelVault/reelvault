import { and, inArray, type SQL, sql } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import type { DatabaseTables, DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { forEachChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";
import type { SchemaTable, TableUpdateSet } from "@/integrations/drizzle-orm/query/table-access/table-access.types";

interface DerivedColumnOptions<TTable extends DatabaseTables> {
	/** Table owning the derived column. */
	table: SchemaTable[TTable];
	/** Column holding the derived value. */
	column: SQLiteColumn;
	/** Primary-key column of the same table; refresh and drift anchor on it. */
	primaryKeyColumn: SQLiteColumn;
	/** The update that writes `expression` into `column`; typed at the concrete call site. */
	set: TableUpdateSet<TTable>;
	/** SQL that derives the value from the live rows. */
	expression: SQL;
	/** SQL predicate that is true when the stored value disagrees with the live rows. */
	driftExpression: SQL | undefined;
	/** Full UPDATE statement for the offline rebuild that bypasses the Drizzle client. */
	rawExpression?: string | undefined;
}

/**
 * The refresh / backfill / drift trio every stored derived column shares.
 * The expressions are passed in verbatim so `db:check` and the live
 * writers cannot disagree about how a value is derived.
 */
export function createDerivedColumnWriter<TTable extends DatabaseTables>({
	table,
	column,
	primaryKeyColumn,
	set,
	expression,
	driftExpression,
	rawExpression,
}: DerivedColumnOptions<TTable>) {
	return {
		/** The raw statement carried through for the offline catalog rebuild. */
		rawExpression,

		refresh: async (entityIds: readonly string[], tx?: DatabaseTransaction): Promise<void> => {
			const ids = [...new Set(entityIds)];
			if (ids.length === 0) return;

			const client = databaseFactory.getClient({ tx });
			// A row whose stored value already matches is left alone: SQLite would rewrite the row and
			// every index of the column even for an equal value. `IS NOT` compares NULLs as equal values.
			const disagrees = sql`${column} IS NOT (${expression})`;
			await forEachChunked(ids, async (chunk) => {
				await client
					.update(table)
					.set(set)
					.where(and(inArray(primaryKeyColumn, chunk), disagrees));
			});
		},

		backfill: async (tx?: DatabaseTransaction): Promise<void> => {
			const client = databaseFactory.getClient({ tx });
			const [row] = await client.select({ one: sql`1` }).from(table).where(driftExpression).limit(1);
			if (!row) return;

			await client.update(table).set(set).where(driftExpression);
		},

		findDrift: async (limit = 20): Promise<{ count: number; ids: string[] }> => {
			const client = databaseFactory.getClient();
			const [[countRow], rows] = await Promise.all([
				client
					.select({ count: sql<number>`count(*)`.mapWith(Number) })
					.from(table)
					.where(driftExpression),
				client.select({ id: primaryKeyColumn }).from(table).where(driftExpression).orderBy(primaryKeyColumn).limit(limit),
			]);

			return { count: countRow?.count ?? 0, ids: rows.map((row) => String(row.id)) };
		},
	};
}
