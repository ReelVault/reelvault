import { and, eq, inArray, isNull, lt, type SQL, sql } from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";

import { schema } from "@/integrations/drizzle-orm/database.schema";

import type { TerminalRowsPurgeOptions } from "./worker-jobs.types";

export const items = schema.workerJobs;
export const operations = schema.workerOperations;

/** Clears a running job's claim identically across every terminal/recovery transition. */
export const RELEASE_CLAIM = { leaseUntil: null, runnerId: null, claimToken: null } as const;

/**
 * WHERE guard for a running-job transition, optionally scoped to a runner,
 * claim token and attempt. The attempt guard is for writes requested by the
 * handler itself, which has no claim token: a force-released attempt that a
 * newer claim already replaced must not move the newer row.
 */
export function runningJobWhere(id: string, runnerId?: string, claimToken?: string, attempts?: number): SQL | undefined {
	return and(
		eq(items.id, id),
		eq(items.status, "running"),
		...(runnerId ? [eq(items.runnerId, runnerId)] : []),
		...(claimToken ? [eq(items.claimToken, claimToken)] : []),
		...(attempts === undefined ? [] : [eq(items.attempts, attempts)]),
	);
}

/** Counts rows per non-null `operationId` — the per-operation counter aggregation shared by job transitions. */
export function toOperationCounts(rows: ReadonlyArray<{ operationId: string | null }>): Map<string, number> {
	const counts = new Map<string, number>();
	for (const row of rows) {
		if (row.operationId) counts.set(row.operationId, (counts.get(row.operationId) ?? 0) + 1);
	}

	return counts;
}

/** Applies one operation-counter mutation per operation, in first-seen order. */
export async function applyOperationCounts(
	counts: ReadonlyMap<string, number>,
	apply: (operationId: string, amount: number) => Promise<unknown>,
): Promise<void> {
	for (const [operationId, amount] of counts) {
		await apply(operationId, amount);
	}
}

/** Statuses a job still holds a run slot or waits for one in. */
export const ACTIVE_JOB_STATUSES = ["pending", "running"] as const;

/** Literal SQL forms of the closed status list: no interpolation reaches `sql.raw`. */
const ACTIVE_JOB_STATUS_LITERALS: Readonly<Record<(typeof ACTIVE_JOB_STATUSES)[number], string>> = {
	pending: "'pending'",
	running: "'running'",
};

/**
 * Active-status predicate with the statuses inlined as SQL literals. They are
 * frozen server constants, never request input, so there is no injection
 * surface; a bound parameter would hide them from SQLite's planner and make the
 * partial unique index `worker_jobs_active_dedupe_unique` (and every
 * status-leading index) unusable for a dedupe lookup, which then scans the whole
 * active backlog.
 *
 * `sql.raw` bypasses binding and escaping, so a status must stay plain
 * identifier-like text (letters, digits, `_`): never request input.
 */
export const activeJobStatusWhere: SQL = sql`${items.status} IN (${sql.raw(
	ACTIVE_JOB_STATUSES.map((status) => ACTIVE_JOB_STATUS_LITERALS[status]).join(", "),
)})`;

/** Statuses a job never leaves. */
export const TERMINAL_JOB_STATUSES = ["completed", "failed", "cancelled"] as const;

/** Status condition of a purge: every terminal status, or the one `options` names. */
export function terminalStatusWhere(column: SQLiteColumn, options: TerminalRowsPurgeOptions): SQL {
	return options.status === "all_terminal" || !options.status ? inArray(column, TERMINAL_JOB_STATUSES) : eq(column, options.status);
}

/** Operation-less jobs in a terminal state, optionally older than the cutoff. */
export function terminalStandaloneJobsWhere(options: TerminalRowsPurgeOptions): SQL | undefined {
	const conditions = [terminalStatusWhere(items.status, options), isNull(items.operationId)];
	if (options.cutoffDate) {
		conditions.push(lt(items.createdAt, options.cutoffDate));
	}

	return and(...conditions);
}
