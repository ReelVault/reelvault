import type { AdminWorkerJobsQuery } from "@reelvault/sdk/common";
import { and, eq, exists, gte, inArray, lte, or, sql } from "drizzle-orm";

import { databaseFactory } from "@/integrations/drizzle-orm/database.factory";
import type { DatabaseTransaction } from "@/integrations/drizzle-orm/database.types";
import { anyOf, filterInArray, filterLike, parseIdList } from "@/integrations/drizzle-orm/query/parsing/filtering.parser";
import { buildWhereConditions, type QueryMap } from "@/integrations/drizzle-orm/query/parsing/query.parser";
import { applySorting } from "@/integrations/drizzle-orm/query/parsing/sorting.parser";
import { forEachChunked, mapChunked } from "@/integrations/drizzle-orm/query/table-access/chunking.utils";
import { findOffsetPage } from "@/integrations/drizzle-orm/query/table-access/reads.reader";
import { filterSignature } from "@/integrations/drizzle-orm/query/table-access/row-count.cache";
import { defineTableAccess } from "@/integrations/drizzle-orm/query/table-access/table-access.factory";
import { readWorkerJobSummaryPage } from "@/repositories/workers/worker-job.projection";
import type { ActiveWorkerItem, EnqueueWorkerItemInput, WorkerItem, WorkerItemSummary } from "@/repositories/workers/worker-jobs.types";
import { activeJobStatusWhere, applyOperationCounts, items, operations, toOperationCounts } from "@/repositories/workers/worker-jobs.utils";
import { workerOperationRepository } from "@/repositories/workers/worker-operation/worker-operation.repository";
import type { CreateWorkerOperationInput } from "@/repositories/workers/worker-operation.types";
import { toMap, unique } from "@/utils/array/array.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { parseDateBound } from "@/utils/time/time.utils";

const jobsAccess = defineTableAccess("workerJobs", { primaryKeyColumn: "id" });

export type WorkerJobFilters = Pick<AdminWorkerJobsQuery, "q" | "workerId" | "status" | "createdFrom" | "createdTo">;
export interface WorkerJobSorting {
	sortBy: NonNullable<AdminWorkerJobsQuery["sortBy"]>;
	sortOrder: "asc" | "desc";
}

const JOB_SORT_DEFAULTS = { sortBy: "createdAt", sortOrder: "desc" } as const;

/** `q` searches the opaque job id and the human-facing dedupe key, reference and error text. */
export const workerJobQueryMap: QueryMap<WorkerJobFilters, WorkerJobSorting> = {
	filters: {
		q: (value) => {
			const term = value.trim();
			if (!term) return anyOf();

			return anyOf(
				filterLike(items.id, term),
				filterLike(items.dedupeKey, term),
				filterLike(items.referenceId, term),
				filterLike(items.error, term),
			);
		},
		workerId: (value) => filterInArray(items.workerId, parseIdList(value)),
		status: (value) => eq(items.status, value),
		createdFrom: (value) => gte(items.createdAt, parseDateBound(value, "createdFrom")),
		createdTo: (value) => lte(items.createdAt, parseDateBound(value, "createdTo")),
	},
	orderBy: {
		createdAt: items.createdAt,
		updatedAt: items.updatedAt,
		status: items.status,
	},
	defaults: JOB_SORT_DEFAULTS,
};

export interface EnqueueManyOptions {
	countOperationTotals?: boolean;
	/**
	 * Operation row to insert in this same transaction before the jobs: the
	 * caller just minted the id and nothing else can reference it yet. One
	 * commit for the operation and its first jobs instead of two; a dedupe hit
	 * still deletes the row afterwards, but pays one delete instead of an
	 * insert plus a delete. A repeated page inserts the same id and the insert
	 * is a no-op.
	 */
	createOperation?: CreateWorkerOperationInput | undefined;
	/**
	 * Operation ids the caller created in this same call and already knows:
	 * the batch validation does not re-select them. Only pass ids whose
	 * existence and non-cancelled state this call established itself — an
	 * operation cancelled in the gap is refused at claim time instead.
	 */
	knownOperationIds?: readonly string[] | undefined;
}

export async function enqueue(input: EnqueueWorkerItemInput, options: EnqueueManyOptions = {}): Promise<WorkerItem> {
	const [item] = await enqueueMany([input], options);
	// Empty result means the dedupe fetch-back found no active row either —
	// the previously-active job went terminal mid-race, so the trigger cannot
	// be satisfied right now (client retries); never a raw 500.
	if (!item) throw new DomainError("conflict", `Failed to enqueue item for worker "${input.workerId}"`, { code: "worker.enqueue_failed" });

	return item;
}

export async function enqueueMany(inputs: EnqueueWorkerItemInput[], options: EnqueueManyOptions = {}): Promise<WorkerItem[]> {
	if (inputs.length === 0) return [];

	return await databaseFactory.transaction(
		async (tx) => {
			// Before validation: the row is what a known operation id promises exists.
			if (options.createOperation) await workerOperationRepository.ensure(options.createOperation, tx);
			await validateBatchRelations(inputs, tx, options.knownOperationIds);

			const values = inputs.map((input) => ({
				id: input.id,
				workerId: input.workerId,
				operationId: input.operationId,
				dependsOnJobId: input.dependsOnJobId ?? input.dependsOnTaskIds?.[0] ?? null,
				data: input.data,
				dedupeKey: input.dedupeKey,
				referenceType: input.referenceType,
				referenceId: input.referenceId,
				priority: input.priority,
				maxAttempts: input.maxAttempts,
				backoffType: input.backoffType,
				backoffDelayMs: input.backoffDelayMs,
				runAt: input.runAt,
			}));

			const insertedItems: WorkerItem[] = [];
			await forEachChunked(values, async (chunkValues) => {
				const inserted = await tx.insert(items).values(chunkValues).onConflictDoNothing().returning();
				insertedItems.push(...inserted);
			});

			// Only actually-inserted rows count toward the operation total —
			// dedupe fetch-backs were already counted at first enqueue. Resume
			// pre-sets the total and passes `countOperationTotals: false`.
			const insertedPerOperation = options.countOperationTotals === false ? null : toOperationCounts(insertedItems);
			await fetchDedupedExisting(inputs, insertedItems, tx);

			if (insertedPerOperation) {
				await applyOperationCounts(insertedPerOperation, (operationId, amount) =>
					workerOperationRepository.incrementTotalItems(operationId, amount, tx),
				);
			}

			return insertedItems;
		},
		{ immediate: true },
	);
}

export async function findItem(id: string, tx?: DatabaseTransaction): Promise<WorkerItem | undefined> {
	const [item] = await databaseFactory.getClient({ tx }).select().from(items).where(eq(items.id, id)).limit(1);

	return item;
}

export async function findActiveByDedupeKey(
	workerId: string,
	dedupeKey: string,
	tx?: DatabaseTransaction,
): Promise<ActiveWorkerItem | undefined> {
	const [item] = await databaseFactory
		.getClient({ tx })
		.select({ id: items.id, operationId: items.operationId })
		.from(items)
		.where(and(eq(items.workerId, workerId), eq(items.dedupeKey, dedupeKey), activeJobStatusWhere))
		.limit(1);

	return item;
}

/** Batch variant of {@link findActiveByDedupeKey} — used to validate a bulk enqueue before it inserts anything. */
export async function findActiveByWorkerAndDedupeKeys(workerId: string, dedupeKeys: readonly string[]): Promise<ActiveWorkerItem[]> {
	if (dedupeKeys.length === 0) return [];

	return await mapChunked(unique(dedupeKeys), (chunkKeys) =>
		databaseFactory
			.getClient()
			.select({ id: items.id, operationId: items.operationId })
			.from(items)
			.where(and(eq(items.workerId, workerId), inArray(items.dedupeKey, chunkKeys), activeJobStatusWhere)),
	);
}

export async function listItems(
	options: WorkerJobFilters & Pick<AdminWorkerJobsQuery, "sortBy" | "sortOrder"> & { limit: number; offset: number },
): Promise<{ items: WorkerItemSummary[]; total: number }> {
	const where = buildWhereConditions(options, workerJobQueryMap.filters);
	const sortBy = options.sortBy ?? JOB_SORT_DEFAULTS.sortBy;
	const sortOrder = options.sortOrder ?? JOB_SORT_DEFAULTS.sortOrder;
	const { data: rows, total } = await findOffsetPage({
		access: jobsAccess,
		where,
		orderBy: applySorting(workerJobQueryMap.orderBy[sortBy], sortOrder),
		limit: options.limit,
		offset: options.offset,
		tiebreakerOrder: sortOrder,
		findMany: async (page) => await readWorkerJobSummaryPage(databaseFactory.getClient(), page),
		count: () => jobsAccess.count({ where }),
		// Only filter values key the total; page, limit and sort must not trigger a new scan.
		countKey: filterSignature(options, workerJobQueryMap.filters),
	});

	return { items: rows, total };
}

/**
 * Full discovery of every worker id with due pending work. This walks the whole
 * due backlog to deduplicate ids, so the poll loop only runs it on a slow sweep
 * cadence to find unregistered/orphaned workers.
 */
export async function findPendingWorkerIds(now: Date = new Date()): Promise<string[]> {
	const rows = await databaseFactory
		.getClient()
		.selectDistinct({ workerId: items.workerId })
		.from(items)
		.where(and(eq(items.status, "pending"), lte(items.runAt, now)));

	return rows.map((r) => r.workerId);
}

/**
 * Fast-path probe for a known worker set: one statement whose `json_each` scan
 * probes each registered worker with an `EXISTS` seek on the claim index
 * (`worker_id, status, priority, run_at, created_at`), instead of one query per
 * worker or a walk of the due backlog. The `INDEXED BY` hint pins that seek:
 * without it the planner can walk the pending-poll index once per probe on some
 * statistics (measured 10.8 ms vs 0.003 ms for the poll). The `json_each`
 * source and the hint are raw fragments the builder cannot express; table and
 * column identifiers come from the schema, and the index name is the one
 * declared in `worker.schema.ts`, so a rename fails loudly here.
 */
export async function findPendingWorkerIdsAmong(workerIds: readonly string[], now: Date = new Date()): Promise<string[]> {
	const ids = unique(workerIds);
	if (ids.length === 0) return [];

	const client = databaseFactory.getClient();
	const rows = await client
		.select({ workerId: sql<string>`probe.value` })
		.from(sql`json_each(${JSON.stringify(ids)}) AS probe`)
		.where(
			exists(
				client
					.select({ one: sql`1` })
					.from(sql`${items} INDEXED BY ${sql.identifier("worker_jobs_claim_idx")}`)
					.where(and(eq(items.workerId, sql`probe.value`), eq(items.status, "pending"), lte(items.runAt, now))),
			),
		);

	return rows.map((row) => row.workerId);
}

/** Batched lookup of dependency-parent statuses for the candidate set. */
export async function loadParentStatuses(
	candidates: Array<{ dependsOnJobId: string | null }>,
	tx: DatabaseTransaction,
): Promise<Map<string, string>> {
	const parentStatuses = new Map<string, string>();
	const dependencyIds = new Set<string>();
	for (const c of candidates) {
		if (c.dependsOnJobId) dependencyIds.add(c.dependsOnJobId);
	}

	const parentRows = await mapChunked([...dependencyIds], (chunkIds) =>
		tx.select({ id: items.id, status: items.status }).from(items).where(inArray(items.id, chunkIds)),
	);
	for (const parent of parentRows) parentStatuses.set(parent.id, parent.status);

	return parentStatuses;
}

/**
 * Validates every distinct operation referenced by the batch (mixed batches
 * would otherwise only validate the first one and desync the other counter)
 * plus all task dependencies. Batched lookups: a "refresh everything" enqueue
 * references thousands of items but only a handful of distinct operations.
 */
async function validateBatchRelations(
	inputs: EnqueueWorkerItemInput[],
	tx: DatabaseTransaction,
	knownOperationIds?: readonly string[],
): Promise<void> {
	const known = knownOperationIds ? new Set(knownOperationIds) : undefined;
	const operationIds = new Set<string>();
	for (const input of inputs) {
		if (input.operationId && !known?.has(input.operationId)) operationIds.add(input.operationId);
	}

	const operationRows = await mapChunked([...operationIds], (chunkIds) =>
		tx.select({ id: operations.id, cancelRequested: operations.cancelRequested }).from(operations).where(inArray(operations.id, chunkIds)),
	);

	const operationById = toMap(operationRows, (row) => row.id);
	for (const operationId of operationIds) {
		const operation = operationById.get(operationId);
		if (!operation)
			throw new DomainError("not_found", `Worker operation not found: ${operationId}`, { code: "worker.operation_not_found" });

		if (operation.cancelRequested)
			throw new DomainError("conflict", `Worker operation has been cancelled: ${operationId}`, { code: "worker.operation_cancelled" });
	}

	const dependencyIds = new Set<string>();
	for (const input of inputs) {
		const depId = input.dependsOnJobId ?? input.dependsOnTaskIds?.[0];
		if (depId) dependencyIds.add(depId);
	}

	const dependencyById = new Map<string, { id: string; operationId: string | null }>();
	const depRows = await mapChunked([...dependencyIds], (chunkIds) =>
		tx.select({ id: items.id, operationId: items.operationId }).from(items).where(inArray(items.id, chunkIds)),
	);
	for (const dep of depRows) dependencyById.set(dep.id, dep);

	for (const input of inputs) {
		assertDependencyValid(input, dependencyById);
	}
}

/** One task's dependency must exist, must not be the task itself, and must share its operation. */
function assertDependencyValid(
	input: EnqueueWorkerItemInput,
	dependencyById: Map<string, { id: string; operationId: string | null }>,
): void {
	const depId = input.dependsOnJobId ?? input.dependsOnTaskIds?.[0];
	if (!depId) return;

	if (!input.operationId) {
		throw new DomainError("validation", "Worker task dependencies require a non-empty operationId", {
			code: "worker.dependency_invalid",
		});
	}

	if (depId === input.id) {
		throw new DomainError("conflict", "Worker task dependency cannot reference itself", { code: "worker.dependency_self" });
	}

	const dep = dependencyById.get(depId);
	if (!dep) {
		throw new DomainError("not_found", `Worker dependency task not found: ${depId}`, { code: "worker.dependency_not_found" });
	}

	if (dep.operationId !== input.operationId) {
		throw new DomainError("validation", "Worker task dependencies must belong to the same operation", {
			code: "worker.dependency_other_operation",
		});
	}
}

/** Re-attaches already-pending/running rows that lost the dedupe race to the fetch-back. */
async function fetchDedupedExisting(inputs: EnqueueWorkerItemInput[], insertedItems: WorkerItem[], tx: DatabaseTransaction): Promise<void> {
	if (insertedItems.length >= inputs.length) return;

	const insertedIds = new Set(insertedItems.map((i) => i.id));
	const missingInputs = inputs.filter((input) => input.dedupeKey && !insertedIds.has(input.id));
	if (missingInputs.length === 0) return;

	// Deduplicate (workerId, dedupeKey) pairs; the pairs stay the chunking unit,
	// so chunk sizes are unchanged, but the grouped form binds fewer parameters
	// per statement (1 + pairs instead of 2 + 2 * pairs).
	const pairs = new Map<string, { workerId: string; dedupeKey: string }>();
	for (const input of missingInputs) {
		if (!input.dedupeKey) continue;

		pairs.set(`${input.workerId}\u0000${input.dedupeKey}`, { workerId: input.workerId, dedupeKey: input.dedupeKey });
	}

	const existingRows = await mapChunked([...pairs.values()], (chunkPairs) => {
		// Group the chunk by worker: one `worker_id = ? AND dedupe_key IN (...)`
		// branch instead of one OR branch per pair. The planner still picks
		// `worker_jobs_worker_status_created_idx (worker_id, status, created_at)`:
		// a `dedupe_key IN (...)` list does not satisfy the partial unique index's
		// `IS NOT NULL` implication. The win is per row - one IN list evaluated
		// instead of a 500-term OR tree - not a different index.
		const keysByWorker = new Map<string, string[]>();
		for (const pair of chunkPairs) {
			const keys = keysByWorker.get(pair.workerId);
			if (keys) keys.push(pair.dedupeKey);
			else keysByWorker.set(pair.workerId, [pair.dedupeKey]);
		}

		return tx
			.select()
			.from(items)
			.where(
				and(
					activeJobStatusWhere,
					or(...[...keysByWorker].map(([workerId, keys]) => and(eq(items.workerId, workerId), inArray(items.dedupeKey, keys)))),
				),
			);
	});
	insertedItems.push(...existingRows);
}
