import { systemResourcesService } from "@/config/system-resources.service";
import { createPageResponse, resolvePageParams } from "@/integrations/drizzle-orm/query/pagination.utils";
import type { WorkerItem } from "@/repositories/workers/worker-jobs.types";
import { workerJobRepository } from "@/repositories/workers/worker-jobs/worker-jobs.repository";
import type { WorkerOperationRecord, WorkerOperationStatus } from "@/repositories/workers/worker-operation.types";
import { workerOperationRepository } from "@/repositories/workers/worker-operation/worker-operation.repository";
import { createLoopYielder } from "@/utils/async/event-loop.utils";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { safeParseJson } from "@/utils/text/json.utils";
import { unprimeCancelledMetadataRefresh, unprimeCancelledMetadataRefreshes } from "@/workers/utils/metadata-refresh-cancel.utils";
import { terminalPurgeFilter, type TerminalPurgeRequest } from "@/workers/utils/worker-purge.utils";
import { toJobContract, toOperationContract } from "@/workers/utils/worker-stats.mapper";
import type { WorkerOperationJobsQuery } from "@/workers/worker.types";

import { getWorkerRuntime } from "./worker.runtime";

/** Cancelled jobs re-read per page during resume — bounded memory for huge operations. */
const RESUME_PAGE_SIZE = 5000;
const resumeLog = createLogger("WorkerOperationsService");

/**
 * Whether a cancelled row's dependency has already been re-enqueued (or was
 * never part of this resume). A dependency without a replacement keeps its
 * stored id: when it points at a cancelled row, `claimBlocker` cancels the
 * child on the next poll instead of letting it run before its prerequisite.
 */
function resumeDependencyReady(
	item: WorkerItem,
	replacementIds: ReadonlyMap<string, string>,
	insertedOldIds: ReadonlySet<string>,
): boolean {
	const dependencyId = item.dependsOnJobId;
	if (!dependencyId) return true;
	if (!replacementIds.has(dependencyId)) return true;

	return insertedOldIds.has(dependencyId);
}

function groupByWorker(items: readonly WorkerItem[]): Map<string, WorkerItem[]> {
	const byWorker = new Map<string, WorkerItem[]>();
	for (const item of items) {
		const group = byWorker.get(item.workerId) ?? [];
		group.push(item);
		byWorker.set(item.workerId, group);
	}

	return byWorker;
}

function resumeReplacementId(item: WorkerItem, replacementIds: ReadonlyMap<string, string>): string {
	const replacementId = replacementIds.get(item.id);
	if (!replacementId) {
		throw new DomainError("internal", `Resume lost the replacement id for task ${item.id}`, {
			code: "worker.resume_state_invalid",
		});
	}

	return replacementId;
}

/** The enqueue entry for one cancelled row, with its dependency remapped to the replacement's id. */
function buildResumeEntry(item: WorkerItem, operationId: string, replacementIds: ReadonlyMap<string, string>) {
	const dependsOnJobId = item.dependsOnJobId;

	return {
		id: resumeReplacementId(item, replacementIds),
		data: safeParseJson(item.data) ?? item.data,
		options: {
			operationId,
			// Preserve scheduling metadata; attempts reset to a fresh budget.
			priority: item.priority,
			attempts: item.maxAttempts,
			backoff: { type: item.backoffType, delayMs: item.backoffDelayMs },
			...(item.dedupeKey ? { dedupeKey: item.dedupeKey } : {}),
			...(item.referenceType && item.referenceId ? { reference: { type: item.referenceType, id: item.referenceId } } : {}),
			...(dependsOnJobId ? { dependsOnJobId: replacementIds.get(dependsOnJobId) ?? dependsOnJobId } : {}),
		},
	};
}

/** Enqueues one ready layer, worker group by worker group, and records which replacements were actually stored. */
async function enqueueResumeLayer(
	layer: readonly WorkerItem[],
	operationId: string,
	replacementIds: Map<string, string>,
	insertedOldIds: Set<string>,
): Promise<number> {
	let resumed = 0;
	for (const [workerId, group] of groupByWorker(layer)) {
		const definition = getWorkerRuntime().registry.get(workerId);
		if (!definition) {
			for (const item of group) replacementIds.delete(item.id);
			resumeLog.warn("Skipping resume group — worker is no longer registered", {
				workerId,
				operationId,
				items: group.length,
			});
			continue;
		}

		const queued = await getWorkerRuntime().queue.enqueueMany(
			workerId,
			group.map((item) => buildResumeEntry(item, operationId, replacementIds)),
			// The operation total was pre-set by the caller — per-insert increments
			// would double it and skew completion.
			{ countOperationTotals: false },
		);

		// A dedupe hit returns the existing active row instead of inserting the
		// replacement, so drop its mapping: children keep the old id rather than
		// referencing a row that was never written.
		const queuedIds = new Set(queued.map((row) => row.id));
		for (const item of group) {
			const replacementId = replacementIds.get(item.id);
			if (replacementId && queuedIds.has(replacementId)) insertedOldIds.add(item.id);
			else replacementIds.delete(item.id);
		}
		resumed += group.length;
	}

	return resumed;
}

/**
 * Re-enqueues one page. Layers run parents before children: the enqueue
 * validates every dependency against stored rows, so a batch may not insert a
 * parent that a sibling in the same batch depends on.
 */
async function enqueueResumePage(
	items: readonly WorkerItem[],
	operationId: string,
	replacementIds: Map<string, string>,
	insertedOldIds: Set<string>,
): Promise<number> {
	let resumed = 0;
	let pending: readonly WorkerItem[] = items;
	while (pending.length > 0) {
		let layer: readonly WorkerItem[] = pending.filter((item) => resumeDependencyReady(item, replacementIds, insertedOldIds));
		if (layer.length === 0) {
			// Impossible for rows enqueued under the dependency rules (a parent
			// must exist before its child). Should legacy data contain a cycle,
			// fall back to the stored ids so the claim pass cancels the children
			// instead of leaving the resume spinning.
			for (const item of pending) replacementIds.delete(item.id);
			layer = pending;
		}

		resumed += await enqueueResumeLayer(layer, operationId, replacementIds, insertedOldIds);
		const layerIds = new Set(layer.map((item) => item.id));
		pending = pending.filter((item) => !layerIds.has(item.id));
	}

	return resumed;
}

export const workerOperationsService = {
	serviceName: "WorkerOperationsService",
	logger: createLogger("WorkerOperationsService"),

	create(input: { type: string; reference?: { type: string; id: string }; error?: string }): Promise<WorkerOperationRecord> {
		return workerOperationRepository.create({
			id: Bun.randomUUIDv7(),
			type: input.type,
			referenceType: input.reference?.type,
			referenceId: input.reference?.id,
			error: input.error,
		});
	},

	async getById(id: string) {
		const operation = await workerOperationRepository.findById(id);

		return operation ? toOperationContract(operation) : undefined;
	},

	async list(
		options: { status?: WorkerOperationStatus | "active" | undefined; page?: number | undefined; limit?: number | undefined } = {},
	) {
		const pagination = resolvePageParams(options, { defaultLimit: 50 });
		const result = await workerOperationRepository.list({
			status: options.status,
			limit: pagination.limit,
			offset: pagination.offset,
		});

		return createPageResponse({
			total: result.total,
			pagination,
			data: result.data.map(toOperationContract),
		});
	},

	async getOperationJobs(id: string, options: WorkerOperationJobsQuery = {}) {
		const pagination = resolvePageParams(options, { defaultLimit: 50 });
		const [summary, { items, total }] = await Promise.all([
			workerOperationRepository.getOperationItemsSummary(id),
			workerOperationRepository.listItems(id, {
				status: options.status,
				search: options.q,
				limit: pagination.limit,
				offset: pagination.offset,
			}),
		]);

		const meta = createPageResponse({ total, pagination });

		return {
			data: items.map((item) => toJobContract(item, item.dependsOnJobId ? [item.dependsOnJobId] : [])),
			summary,
			...meta,
			hasMore: meta.page < meta.totalPages,
		};
	},

	async cancel(id: string): Promise<boolean> {
		const operation = await workerOperationRepository.findById(id);
		if (!operation || (operation.status !== "pending" && operation.status !== "running")) return false;

		// awaits: sequential — the cancel request lands before the pending rows are cancelled
		await workerOperationRepository.requestCancel(id);
		// Pending rows first: the poller claims them without consulting the cancel
		// request, so the window between the two calls must be as short as possible.
		await workerJobRepository.cancelPendingByOperation(id, unprimeCancelledMetadataRefreshes);

		const runningItems = await workerJobRepository.findRunningByOperation(id);
		for (const item of runningItems) {
			getWorkerRuntime().pool.cancel(item.id);
		}

		if (runningItems.length > 0) {
			await mapConcurrent(runningItems, systemResourcesService.getIoConcurrency(), async (item) =>
				workerJobRepository.cancelRunning(item.id),
			);
		}

		for (const item of runningItems) unprimeCancelledMetadataRefresh(item);

		return true;
	},

	/**
	 * Re-enqueues the cancelled jobs of a stopped operation (admin "resume").
	 * `markResumed` pre-sets the operation total to the full cancelled count so a
	 * page-by-page re-enqueue cannot terminalize the operation after its first
	 * chunk completes; the queue inserts then skip counter increments.
	 */
	async resume(id: string): Promise<{ resumed: number }> {
		const operation = await workerOperationRepository.findById(id);
		if (!operation) return { resumed: 0 };

		if (operation.status !== "cancelled") {
			throw new DomainError("validation", `Only cancelled operations can be resumed (status: ${operation.status})`, {
				code: "worker.operation_not_cancelled",
			});
		}

		const total = await workerJobRepository.countCancelledByOperation(id);
		if (total === 0) {
			throw new DomainError("validation", "The operation has no cancelled tasks to resume", { code: "worker.nothing_to_resume" });
		}

		// Clear the cancel request BEFORE re-enqueueing: `enqueueMany` validates the
		// operation and rejects any with `cancelRequested=true`.
		await workerOperationRepository.markResumed(id, total);

		let resumed = 0;
		let cursor: string | undefined;
		// Cancelled id -> the id that replaces it on this resume. A re-enqueued
		// child must point at its replacement: the stored parent id belongs to a
		// cancelled row and `claimBlocker` cancels a child whose parent is
		// cancelled, so copying the old id would strand the child on the next poll.
		const replacementIds = new Map<string, string>();
		const insertedOldIds = new Set<string>();
		// One page is 5,000 rows read and re-enqueued: a synchronous stretch that
		// grows with the backlog. Hand the loop back between pages like retention.
		const yieldLoop = createLoopYielder(0);
		try {
			for (;;) {
				const items = await workerJobRepository.findCancelledByOperation(id, RESUME_PAGE_SIZE, cursor);
				if (items.length === 0) break;

				cursor = items.at(-1)?.id;
				// Every row gets its replacement id before any insert, so a child
				// later in the page can reference the new parent id.
				for (const item of items) replacementIds.set(item.id, Bun.randomUUIDv7());

				resumed += await enqueueResumePage(items, id, replacementIds, insertedOldIds);

				if (items.length < RESUME_PAGE_SIZE) break;
				await yieldLoop();
			}
		} catch (error) {
			// Re-enqueue failed part-way: cancel what was inserted and rebuild the
			// counters from the surviving rows, so the operation cannot sit pending
			// with a total nothing will ever reach.
			// Lazy-loaded to avoid a static cycle with the enqueue helper's module.
			const { rollbackOperation } = await import("./worker-operation.service");
			await rollbackOperation(id, { reconcile: true });
			throw error;
		}

		// The pre-set total counted every cancelled row; rows skipped because the
		// worker is gone or the dedupe key is active never become jobs. Rebuild the
		// counters from the inserted rows so the operation can terminalize.
		await workerOperationRepository.reconcileFromJobs(id);

		return { resumed };
	},

	async cancelAll(): Promise<number> {
		const concurrency = systemResourcesService.getIngestConcurrency();
		let cancelled = 0;
		// `requestCancel` moves an operation out of the "active" set immediately,
		// so re-list from the top each pass instead of paginating (offset paging
		// would skip rows as the result set shrinks). The old code only ever saw
		// the first 1000 active operations.
		let activeOperations = await workerOperationRepository.list({ status: "active", limit: 1000 });
		while (activeOperations.data.length > 0) {
			const results = await mapConcurrent(activeOperations.data, concurrency, async (op) => workerOperationsService.cancel(op.id));
			const batchCancelled = results.filter((wasCancelled) => wasCancelled).length;
			// No progress means the remaining rows cannot be cancelled — stop rather than spin.
			if (batchCancelled === 0) break;

			cancelled += batchCancelled;
			activeOperations = await workerOperationRepository.list({ status: "active", limit: 1000 });
		}

		return cancelled;
	},

	/** With `dryRun` nothing is deleted: the result counts the operations and jobs a purge would remove. */
	purgeHistory(options: TerminalPurgeRequest = {}): Promise<{ deletedOperationsCount: number; deletedJobsCount: number }> {
		const filter = terminalPurgeFilter(options);

		return options.dryRun
			? workerOperationRepository.countTerminalOperations(filter)
			: workerOperationRepository.purgeTerminalOperations(filter);
	},

	cleanupExpired(retentionDays?: number): Promise<number> {
		return retentionDays === undefined
			? workerOperationRepository.cleanupExpired()
			: workerOperationRepository.cleanupExpired(new Date(), retentionDays);
	},

	async remove(id: string): Promise<void> {
		await workerOperationRepository.remove(id);
	},
};

/** The singleton's shape, for callers that inject or declare the operations surface. */
export type WorkerOperationsService = typeof workerOperationsService;
