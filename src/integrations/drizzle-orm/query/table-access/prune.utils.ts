import { and, inArray, lt, type SQL } from "drizzle-orm";
import type { SQLiteColumn, SQLiteTable } from "drizzle-orm/sqlite-core";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import { createLoopYielder } from "@/utils/async/event-loop.utils";
import { DomainError } from "@/utils/errors/domain.errors";

/**
 * Rows removed per DELETE during a retention sweep — bounded so one write never grows without limit.
 * Measured on 50,000 expired sessions: a 500-row DELETE blocks ~3.5 ms (the first batch), 250 rows ~2.6 ms.
 */
export const PRUNE_BATCH_SIZE = 250;

/**
 * Work between real event-loop hand-backs during a sweep. The shared 8 ms background slice set the
 * stall floor at ~9 ms however small a batch was; 2 ms measured a ~2.8 ms stall for a ~40% longer
 * total sweep time, which a background retention pass can afford.
 */
const PRUNE_SLICE_MS = 2;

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
	extraCondition,
}: {
	table: SQLiteTable;
	column: SQLiteColumn;
	idColumn: SQLiteColumn;
	cutoff: Date;
	batchSize?: number | undefined;
	extraCondition?: SQL | undefined;
}): Promise<number> {
	// A batch size that is not a positive whole number never terminates the loop
	// below (0/NaN delete nothing per round; Infinity deletes without a bound).
	const normalizedBatchSize = Math.floor(batchSize);
	if (!Number.isFinite(batchSize) || normalizedBatchSize < 1)
		throw new DomainError("internal", "Prune batch size must be a positive whole number", {
			code: "table_access.prune_batch_size_invalid",
		});

	const yieldLoop = createLoopYielder(PRUNE_SLICE_MS);
	let deleted = 0;
	for (;;) {
		const client = databaseFactory.getClient();
		// No ORDER BY: every row before the cutoff goes, so which batch it falls in does not matter,
		// and sorting the whole expired range per batch would make a long sweep quadratic.
		const condition = extraCondition ? and(lt(column, cutoff), extraCondition) : lt(column, cutoff);
		const expired = client.select({ id: idColumn }).from(table).where(condition).limit(normalizedBatchSize);
		const result = await client.delete(table).where(inArray(idColumn, expired));
		deleted += result.changes;
		if (result.changes < normalizedBatchSize) break;

		await yieldLoop();
	}

	return deleted;
}
