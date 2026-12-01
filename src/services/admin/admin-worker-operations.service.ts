import type {
	AdminWorkerJobsQuery,
	TaskTrigger,
	WorkerCategory,
	WorkerCategoryRunResponse,
	WorkerJob as WorkerJobContract,
	WorkerSummary,
} from "@reelvault/sdk/common";
import { buildAdminPagination, resolvePageParams } from "@/integrations/drizzle-orm/query/pagination.utils";
import { applyFields, parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import type { WorkerFailureDetails } from "@/repositories/worker-jobs/shared.types";
import { recordAuditSafe } from "@/services/admin/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit-context.types";
import { assertFound, DomainError } from "@/utils/domain.errors";
import { createLogger } from "@/utils/logger.utils";
import { assertDateRange } from "@/utils/time.utils";
import { isWorkerFailureDetails } from "@/workers/utils/worker-failure.utils";
import { workerService } from "@/workers/worker.service";

/** A failed job carries its safe failure details in `result`; the raw diagnostic stays in `error`. */
function withFailureDetails(item: WorkerJobContract): WorkerJobContract & { failure?: WorkerFailureDetails | undefined } {
	if (item.status !== "failed" || !isWorkerFailureDetails(item.result)) return item;

	return { ...item, failure: item.result };
}

export const adminWorkerOperationsService = {
	serviceName: "AdminWorkerOperationsService",
	logger: createLogger("AdminWorkerOperationsService"),

	getWorkerSummaries(): Promise<WorkerSummary[]> {
		return workerService.scheduler.listWorkerSummaries();
	},

	getWatchdogState() {
		return workerService.watchdog.getState();
	},

	async runWorker(workerId: string, data?: unknown, context?: AdminAuditContext) {
		const result = await workerService.scheduler.runWorkerManually(workerId, data);
		recordAuditSafe(
			{
				action: "create",
				resourceType: "worker_run",
				resourceId: workerId,
				after: { workerId, ...result },
				context,
			},
			adminWorkerOperationsService.logger,
		);

		return result;
	},

	async runWorkerCategory(category: WorkerCategory, context?: AdminAuditContext): Promise<WorkerCategoryRunResponse> {
		const result = await workerService.scheduler.runWorkerCategoryManually(category);
		recordAuditSafe(
			{
				action: "create",
				resourceType: "worker_category_run",
				resourceId: category,
				after: { category, started: result.started.map((s) => s.workerId), skipped: result.skipped },
				context,
			},
			adminWorkerOperationsService.logger,
		);

		return result;
	},

	async updateWorkerTriggers(workerId: string, triggers: TaskTrigger[], context?: AdminAuditContext) {
		const result = await workerService.scheduler.updateWorkerTriggers(workerId, triggers);
		recordAuditSafe(
			{
				action: "update",
				resourceType: "worker_triggers",
				resourceId: workerId,
				after: { workerId, triggers },
				context,
			},
			adminWorkerOperationsService.logger,
		);

		return result;
	},

	async setScheduleEnabled(workerId: string, enabled: boolean, context?: AdminAuditContext) {
		const result = await workerService.scheduler.setScheduleEnabled(workerId, enabled);
		recordAuditSafe(
			{
				action: "update",
				resourceType: "worker_schedule",
				resourceId: workerId,
				summary: enabled ? "Scheduled runs resumed" : "Scheduled runs paused",
				after: result,
				context,
			},
			adminWorkerOperationsService.logger,
		);

		return result;
	},

	async getItems(query: AdminWorkerJobsQuery = {}) {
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
	},

	async getItem(id: string) {
		const item = await workerService.getItem(id);
		assertFound(item, "Worker item", id);

		return withFailureDetails(item);
	},

	getStats() {
		return workerService.getStats();
	},

	async getOperation(id: string) {
		const operation = await workerService.getOperation(id);
		assertFound(operation, "Worker operation", id);

		return operation;
	},

	getOperations(query?: {
		status?: "pending" | "running" | "completed" | "failed" | "cancelled" | "active" | undefined;
		page?: number | undefined;
		limit?: number | undefined;
	}) {
		return workerService.listOperations(query);
	},

	async getOperationItems(
		id: string,
		query?: {
			status?: "pending" | "running" | "completed" | "failed" | "cancelled" | undefined;
			search?: string | undefined;
			page?: number | undefined;
			limit?: number | undefined;
		},
	) {
		await adminWorkerOperationsService.getOperation(id);

		return workerService.getOperationItems(id, query);
	},

	async cancelOperation(id: string, context?: AdminAuditContext): Promise<{ success: true }> {
		// awaits: sequential — the operation is read before it is cancelled, so the audit can record its prior state
		const operation = await adminWorkerOperationsService.getOperation(id);

		const cancelled = await workerService.cancelOperation(id);
		if (!cancelled) {
			throw new DomainError("conflict", "The worker operation could not be cancelled", {
				code: "worker.operation_cancel_failed",
				params: { operationId: id },
			});
		}

		recordAuditSafe(
			{
				action: "update",
				resourceType: "worker_operation",
				resourceId: id,
				before: operation,
				after: { ...operation, status: "cancelled" },
				context,
			},
			adminWorkerOperationsService.logger,
		);

		return { success: true };
	},

	async resumeOperation(id: string, context?: AdminAuditContext): Promise<{ success: true; resumed: number }> {
		// awaits: sequential — the operation is read before it is resumed, so the audit can record its prior state
		const operation = await adminWorkerOperationsService.getOperation(id);

		const result = await workerService.resumeOperation(id);

		recordAuditSafe(
			{
				action: "update",
				resourceType: "worker_operation",
				resourceId: id,
				before: operation,
				after: { ...operation, status: "pending", resumedTasks: result.resumed },
				context,
			},
			adminWorkerOperationsService.logger,
		);

		return { success: true, resumed: result.resumed };
	},

	/** Read-only preview: `waiting` is the pending-job count of each registered worker. */
	async previewCancelPendingItems(workerId?: string): Promise<{ count: number; byWorker: Array<{ workerId: string; count: number }> }> {
		const summaries = await adminWorkerOperationsService.getWorkerSummaries();
		const byWorker = summaries
			.filter((summary) => !workerId || summary.id === workerId)
			.map((summary) => ({ workerId: summary.id, count: summary.stats.waiting }))
			.filter((entry) => entry.count > 0);

		return { count: byWorker.reduce((sum, entry) => sum + entry.count, 0), byWorker };
	},

	/** Read-only preview of the active operations a cancel-all would stop. */
	async previewCancelAllOperations(): Promise<{ count: number }> {
		const page = await workerService.listOperations({ status: "active", limit: 1 });

		return { count: page.total };
	},

	async cancelAllOperations(context?: AdminAuditContext): Promise<{ count: number }> {
		const count = await workerService.cancelAllOperations();
		recordAuditSafe(
			{
				action: "update",
				resourceType: "worker_operation_batch",
				resourceId: "all_active",
				after: { cancelledCount: count },
				context,
			},
			adminWorkerOperationsService.logger,
		);

		return { count };
	},

	async cancelItem(id: string, context?: AdminAuditContext): Promise<{ success: true }> {
		const item = await adminWorkerOperationsService.getItem(id);
		if (item.status !== "pending" && item.status !== "running") {
			throw new DomainError("conflict", "Only pending or running worker items can be cancelled", {
				code: "worker.item_not_cancellable",
				params: { itemId: id, status: item.status },
			});
		}

		const cancelled = await workerService.cancelItem(id);
		if (!cancelled) {
			throw new DomainError("conflict", "The worker item could not be cancelled", {
				code: "worker.item_cancel_failed",
				params: { itemId: id },
			});
		}

		recordAuditSafe(
			{
				action: "update",
				resourceType: "worker_item",
				resourceId: id,
				before: item,
				after: { ...item, status: "cancelled" },
				context,
			},
			adminWorkerOperationsService.logger,
		);

		return { success: true };
	},

	async retryItem(id: string, context?: AdminAuditContext): Promise<{ success: true; jobId: string }> {
		const item = await adminWorkerOperationsService.getItem(id);
		if (item.status !== "failed") {
			throw new DomainError("conflict", "Only failed worker items can be retried", {
				code: "worker.item_not_retryable",
				params: { itemId: id, status: item.status },
			});
		}

		const retried = await workerService.retryItem(id);
		assertFound(retried, "Worker item", id);

		recordAuditSafe(
			{
				action: "create",
				resourceType: "worker_item",
				resourceId: retried.id,
				summary: `Retried failed worker item ${id}`,
				before: item,
				after: retried,
				context,
			},
			adminWorkerOperationsService.logger,
		);

		return { success: true, jobId: retried.id };
	},

	async cancelPendingItems(workerId?: string, context?: AdminAuditContext): Promise<{ count: number }> {
		const count = await workerService.cancelAllPending(workerId);
		recordAuditSafe(
			{
				action: "update",
				resourceType: "worker_queue",
				resourceId: workerId ?? "all",
				after: { workerId: workerId ?? "all", cancelledCount: count },
				context,
			},
			adminWorkerOperationsService.logger,
		);

		return { count };
	},

	async purgeHistory(
		options: {
			status?: "completed" | "failed" | "cancelled" | "all_terminal" | undefined;
			olderThanDays?: number | undefined;
			dryRun?: boolean | undefined;
		} = {},
		context?: AdminAuditContext,
	): Promise<{ success: true; dryRun: boolean; deletedJobsCount: number; deletedOperationsCount: number }> {
		const result = await workerService.purgeHistory(options);

		// A dry run removes nothing, so there is no change to record.
		if (!options.dryRun) {
			recordAuditSafe(
				{
					action: "delete",
					resourceType: "worker_history",
					resourceId: options.status ?? "all_terminal",
					after: { ...options, ...result },
					context,
				},
				adminWorkerOperationsService.logger,
			);
		}

		return {
			success: true,
			dryRun: options.dryRun === true,
			deletedJobsCount: result.deletedJobsCount,
			deletedOperationsCount: result.deletedOperationsCount,
		};
	},
};
