import { sleep } from "bun";
import { asc, inArray, lt } from "drizzle-orm";
import type { SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";

/** Rows removed per DELETE during a retention sweep — bounded so one write never grows without limit. */
export const PRUNE_BATCH_SIZE = 500;

/**
 * Deletes rows whose `column` is before `cutoff` in bounded batches: read one
 * batch of ids, delete exactly those rows, then yield to the event loop so a
 * long sweep cannot starve HTTP. Returns how many rows were deleted.
 *
 * SQLite is synchronous and single-writer, so an unbounded retention DELETE runs
 * for the whole range on the calling thread and holds the writer lock with it.
 */
export async function pruneBefore({
	table,
	column,
	idColumn,
	cutoff,
	batchSize = PRUNE_BATCH_SIZE,
}: {
	table: SQLiteTable;
	column: SQLiteColumn;
	idColumn: SQLiteColumn;
	cutoff: Date;
	batchSize?: number | undefined;
}): Promise<number> {
	let deleted = 0;
	for (;;) {
		const batch = await databaseFactory
			.getClient()
			.select({ id: idColumn })
			.from(table)
			.where(lt(column, cutoff))
			.orderBy(asc(column), asc(idColumn))
			.limit(batchSize);
		if (batch.length === 0) break;

		const result = await databaseFactory
			.getClient()
			.delete(table)
			.where(
				inArray(
					idColumn,
					batch.map((row) => row.id),
				),
			);
		deleted += result.changes;
		if (result.changes === 0) break;

		// Hand the event loop back between batches so requests are not starved.
		await sleep(0);
	}

	return deleted;
}
