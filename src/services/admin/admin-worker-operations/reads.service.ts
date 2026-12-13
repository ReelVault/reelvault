import type { AdminWorkerJobsQuery, WorkerJob as WorkerJobContract, WorkerSummary } from "@reelvault/sdk/common";
import { buildAdminPagination, resolvePageParams } from "@/integrations/drizzle-orm/query/pagination.utils";
import { applyFields, parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import type { WorkerFailureDetails } from "@/repositories/workers/worker-jobs.types";
import { assertFound } from "@/utils/errors/domain.errors";
import { assertDateRange } from "@/utils/time/time.utils";
import { isWorkerFailureDetails } from "@/workers/utils/worker-failure.utils";
import { workerService } from "@/workers/worker.service";

/** A failed job carries its safe failure details in `result`; the raw diagnostic stays in `error`. */
function withFailureDetails(item: WorkerJobContract): WorkerJobContract & { failure?: WorkerFailureDetails | undefined } {
	if (item.status !== "failed" || !isWorkerFailureDetails(item.result)) return item;

	return { ...item, failure: item.result };
}

export function getWorkerSummaries(): Promise<WorkerSummary[]> {
	return workerService.scheduler.listWorkerSummaries();
}

/** One registered worker's summary; an unknown id is a 404 like any other missing resource. */
export async function getWorkerSummary(workerId: string): Promise<WorkerSummary> {
	const summary = (await getWorkerSummaries()).find((item) => item.id === workerId);
	assertFound(summary, "Worker", workerId);

	return summary;
}

export function getWatchdogState() {
	return workerService.watchdog.getState();
}

export async function getItems(query: AdminWorkerJobsQuery = {}) {
	assertDateRange(query.createdFrom, query.createdTo, "createdFrom", "createdTo");

	const pagination = resolvePageParams(query, { defaultLimit: 50 });
	const result = await workerService.listItems({ ...query, limit: pagination.limit, offset: pagination.offset });
	const fields = parseFields({ fields: query.fields });

	const meta = buildAdminPagination({ total: result.total, page: pagination.page, limit: pagination.limit });

	return {
		...meta,
		hasMore: meta.page < meta.totalPages,
		data: result.items.map((item) => applyFields(withFailureDetails(item), fields)),
	};
}

export async function getItem(id: string) {
	const item = await workerService.getItem(id);
	assertFound(item, "Worker item", id);

	return withFailureDetails(item);
}

export function getStats() {
	return workerService.getStats();
}

export async function getOperation(id: string) {
	const operation = await workerService.getOperation(id);
	assertFound(operation, "Worker operation", id);

	return operation;
}

export function getOperations(query?: {
	status?: "pending" | "running" | "completed" | "failed" | "cancelled" | "active" | undefined;
	page?: number | undefined;
	limit?: number | undefined;
}) {
	return workerService.listOperations(query);
}

export async function getOperationItems(
	id: string,
	query?: {
		status?: "pending" | "running" | "completed" | "failed" | "cancelled" | undefined;
		search?: string | undefined;
		page?: number | undefined;
		limit?: number | undefined;
	},
) {
	await getOperation(id);

	return workerService.getOperationItems(id, query);
}

/** Read-only preview: `waiting` is the pending-job count of each registered worker. */
export async function previewCancelPendingItems(
	workerId?: string,
): Promise<{ count: number; byWorker: Array<{ workerId: string; count: number }> }> {
	const summaries = await getWorkerSummaries();
	const byWorker = summaries
		.filter((summary) => !workerId || summary.id === workerId)
		.map((summary) => ({ workerId: summary.id, count: summary.stats.waiting }))
		.filter((entry) => entry.count > 0);

	return { count: byWorker.reduce((sum, entry) => sum + entry.count, 0), byWorker };
}

/** Read-only preview of the active operations a cancel-all would stop. */
export async function previewCancelAllOperations(): Promise<{ count: number }> {
	const page = await workerService.listOperations({ status: "active", limit: 1 });

	return { count: page.total };
}
