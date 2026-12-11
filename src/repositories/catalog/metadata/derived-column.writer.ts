import { and, getTableColumns, inArray, type SQL, sql } from "drizzle-orm";
import type { SQLiteColumn, SQLiteUpdateSetSource } from "drizzle-orm/sqlite-core";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { schema } from "@/integrations/drizzle-orm/database.schema";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { forEachChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";

interface DerivedColumnOptions {
	/** Metadata column holding the derived value. */
	column: SQLiteColumn;
	/** SQL that derives the value from the live rows. */
	expression: SQL;
	/** SQL predicate that is true when the stored value disagrees with the live rows. */
	driftExpression: SQL | undefined;
	/** Full UPDATE statement for the offline rebuild that bypasses the Drizzle client. */
	rawExpression?: string | undefined;
}

/**
 * The refresh / backfill / drift trio every stored derived metadata column
 * shares. The expressions are passed in verbatim so `db:check` and the live
 * writers cannot disagree about how a value is derived.
 */
export function createDerivedColumnWriter({ column, expression, driftExpression, rawExpression }: DerivedColumnOptions) {
	// Drizzle's `set` takes the table's TypeScript property name, not the DB column name.
	const [key] = Object.entries(getTableColumns(schema.metadata)).find(([, value]) => value === column) ?? [];
	if (key === undefined) throw new Error("Derived column must belong to metadata");
	const setValue = (): SQLiteUpdateSetSource<typeof schema.metadata> => ({ [key]: expression });

	return {
		/** The raw statement carried through for the offline catalog rebuild. */
		rawExpression,

		refresh: async (metadataIds: readonly string[], tx?: DatabaseTransaction): Promise<void> => {
			const ids = [...new Set(metadataIds)];
			if (ids.length === 0) return;

			const client = databaseFactory.getClient({ tx });
			// A title whose stored value already matches is left alone: SQLite would rewrite the row and
			// every index of the column even for an equal value. `IS NOT` compares NULLs as equal values.
			const disagrees = sql`${column} IS NOT (${expression})`;
			await forEachChunked(ids, async (chunk) => {
				await client
					.update(schema.metadata)
					.set(setValue())
					.where(and(inArray(schema.metadata.id, chunk), disagrees));
			});
		},

		backfill: async (tx?: DatabaseTransaction): Promise<void> => {
			const client = databaseFactory.getClient({ tx });
			const [row] = await client.select({ one: sql`1` }).from(schema.metadata).where(driftExpression).limit(1);
			if (!row) return;

			await client.update(schema.metadata).set(setValue()).where(driftExpression);
		},

		findDrift: async (limit = 20): Promise<{ count: number; ids: string[] }> => {
			const client = databaseFactory.getClient();
			const [[countRow], rows] = await Promise.all([
				client
					.select({ count: sql<number>`count(*)`.mapWith(Number) })
					.from(schema.metadata)
					.where(driftExpression),
				client.select({ id: schema.metadata.id }).from(schema.metadata).where(driftExpression).orderBy(schema.metadata.id).limit(limit),
			]);

			return { count: countRow?.count ?? 0, ids: rows.map((row) => row.id) };
		},
	};
}
