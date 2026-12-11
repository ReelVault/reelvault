import { inArray, lt } from "drizzle-orm";
import type { SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";
import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { BACKGROUND_SLICE_MS, createLoopYielder } from "@/utils/async/event-loop.utils";

/** Rows removed per DELETE during a retention sweep — bounded so one write never grows without limit. */
export const PRUNE_BATCH_SIZE = 500;

/**
 * Deletes rows whose `column` is before `cutoff` in bounded batches, one statement
 * per batch: `batchSize` expired ids are chosen and deleted by the same DELETE,
 * so no id travels through JS. The loop is handed back once a slice of batches has
 * run, so a long sweep cannot starve HTTP. Returns how many rows were deleted.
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
	const yieldLoop = createLoopYielder(BACKGROUND_SLICE_MS);
	let deleted = 0;
	for (;;) {
		const client = databaseFactory.getClient();
		// No ORDER BY: every row before the cutoff goes, so which batch it falls in does not matter,
		// and sorting the whole expired range per batch would make a long sweep quadratic.
		const expired = client.select({ id: idColumn }).from(table).where(lt(column, cutoff)).limit(batchSize);
		const result = await client.delete(table).where(inArray(idColumn, expired));
		deleted += result.changes;
		if (result.changes < batchSize) break;

		await yieldLoop();
	}

	return deleted;
}
