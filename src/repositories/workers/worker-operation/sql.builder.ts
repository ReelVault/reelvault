import { type SQL, sql } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";

import { operations } from "@/repositories/workers/worker-operation.utils";

/**
 * Item-ratio progress percent, frozen while `running` holds a live slot (the
 * transcode progress monitor owns the percent then).
 */
export function buildProgressPercentCase(running: SQL | SQLiteColumn, newFinished: SQL): SQL {
	return sql`CASE
					WHEN ${running} > 0 THEN ${operations.progressPercent}
					WHEN ${operations.totalItems} > 0 THEN CAST(ROUND(${newFinished} * 100.0 / ${operations.totalItems}) AS INTEGER)
					ELSE 100
				END`;
}

/**
 * Status CASE frame shared by the job-finishing writers: a cancelled operation
 * stays cancelled, `branches` decides the finished/pending cases and a live
 * running slot keeps the operation running.
 */
export function buildStatusCase(running: SQL | SQLiteColumn, branches: SQL): SQL {
	return sql`CASE
					WHEN ${operations.status} = 'cancelled' THEN 'cancelled'
					${branches}
					WHEN ${running} > 0 THEN 'running'
					ELSE ${operations.status}
				END`;
}

export interface FinishedConditionOptions {
	/** A zero-item operation has no work to finish, so an EOF alone must not terminalize it (stream slots). */
	requireNonZeroTotal?: boolean;
	/** A cancellation request — or an already cancelled status — always beats finishing (stream slots). */
	requireNotCancelled?: boolean;
}

/**
 * The one terminal condition of an operation: every item finished and no live
 * slot left. The job-finishing writers take it plain; the stream-slot writer
 * adds the guards above, because a natural EOF must not stamp `completedAt`
 * for work that never existed or for an operation the user cancelled.
 */
export function buildFinishedCondition(running: SQL | SQLiteColumn, newFinished: SQL, options: FinishedConditionOptions = {}): SQL {
	const conditions: SQL[] = [sql`${newFinished} >= ${operations.totalItems}`, sql`${running} = 0`];
	if (options.requireNonZeroTotal) conditions.push(sql`${operations.totalItems} > 0`);
	if (options.requireNotCancelled) conditions.push(sql`NOT ${operations.cancelRequested} AND ${operations.status} != 'cancelled'`);

	return sql`(${sql.join(conditions, sql` AND `)})`;
}

/** Stamps `now` once the operation is finished and idle, otherwise keeps `completedAt`. */
export function buildCompletedAtCase(
	running: SQL | SQLiteColumn,
	newFinished: SQL,
	now: Date,
	options: FinishedConditionOptions = {},
): SQL {
	return sql`CASE WHEN ${buildFinishedCondition(running, newFinished, options)} THEN ${Math.floor(now.getTime() / 1000)} ELSE ${operations.completedAt} END`;
}
