import type { TaskTrigger, WorkerCategory, WorkerCategoryRunResponse } from "@reelvault/sdk/common";

import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { assertFound, DomainError } from "@/utils/errors/domain.errors";
import { workerService } from "@/workers/worker.service";

import { adminWorkerOperationsLog } from "./admin-worker-operations.logger";
import { getItem, getOperation } from "./reads.service";

export async function runWorker(workerId: string, data?: unknown, context?: AdminAuditContext) {
	const result = await workerService.scheduler.runWorkerManually(workerId, data);
	recordAuditSafe(
		{
			action: "create",
			resourceType: "worker_run",
			resourceId: workerId,
			after: { workerId, ...result },
			context,
		},
		adminWorkerOperationsLog.logger,
	);

	return result;
}

export async function runWorkerCategory(category: WorkerCategory, context?: AdminAuditContext): Promise<WorkerCategoryRunResponse> {
	const result = await workerService.scheduler.runWorkerCategoryManually(category);
	recordAuditSafe(
		{
			action: "create",
			resourceType: "worker_category_run",
			resourceId: category,
			after: { category, started: result.started.map((s) => s.workerId), skipped: result.skipped },
			context,
		},
		adminWorkerOperationsLog.logger,
	);

	return result;
}

export async function updateWorkerTriggers(workerId: string, triggers: TaskTrigger[], context?: AdminAuditContext) {
	const result = await workerService.scheduler.updateWorkerTriggers(workerId, triggers);
	recordAuditSafe(
		{
			action: "update",
			resourceType: "worker_triggers",
			resourceId: workerId,
			after: { workerId, triggers: result },
			context,
		},
		adminWorkerOperationsLog.logger,
	);

	return result;
}

async function applyScheduleFlag(workerId: string, enabled: boolean | undefined, context?: AdminAuditContext) {
	if (enabled === undefined) return await workerService.scheduler.getScheduleState(workerId);

	return await setScheduleEnabled(workerId, enabled, context);
}

export async function updateWorker(
	workerId: string,
	body: { enabled?: boolean | undefined; triggers?: TaskTrigger[] | undefined },
	context?: AdminAuditContext,
) {
	const triggers = body.triggers;
	let updatedTriggers: TaskTrigger[] | undefined;
	if (triggers !== undefined) updatedTriggers = await updateWorkerTriggers(workerId, triggers, context);

	const state = await applyScheduleFlag(workerId, body.enabled, context);

	return updatedTriggers === undefined ? state : { ...state, triggers: updatedTriggers };
}

export async function setScheduleEnabled(workerId: string, enabled: boolean, context?: AdminAuditContext) {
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
		adminWorkerOperationsLog.logger,
	);

	return result;
}

export async function cancelOperation(id: string, context?: AdminAuditContext): Promise<{ success: true }> {
	// awaits: sequential — the operation is read before it is cancelled, so the audit can record its prior state
	const operation = await getOperation(id);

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
		adminWorkerOperationsLog.logger,
	);

	return { success: true };
}

export async function resumeOperation(id: string, context?: AdminAuditContext): Promise<{ success: true; resumed: number }> {
	// awaits: sequential — the operation is read before it is resumed, so the audit can record its prior state
	const operation = await getOperation(id);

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
		adminWorkerOperationsLog.logger,
	);

	return { success: true, resumed: result.resumed };
}

export async function cancelAllOperations(context?: AdminAuditContext): Promise<{ count: number }> {
	const count = await workerService.cancelAllOperations();
	recordAuditSafe(
		{
			action: "update",
			resourceType: "worker_operation_batch",
			resourceId: "all_active",
			after: { cancelledCount: count },
			context,
		},
		adminWorkerOperationsLog.logger,
	);

	return { count };
}

export async function cancelItem(id: string, context?: AdminAuditContext): Promise<{ success: true }> {
	const item = await getItem(id);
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
		adminWorkerOperationsLog.logger,
	);

	return { success: true };
}

export async function retryItem(id: string, context?: AdminAuditContext): Promise<{ success: true; jobId: string }> {
	const item = await getItem(id);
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
		adminWorkerOperationsLog.logger,
	);

	return { success: true, jobId: retried.id };
}

export async function cancelPendingItems(workerId?: string, context?: AdminAuditContext): Promise<{ count: number }> {
	const count = await workerService.cancelAllPending(workerId);
	recordAuditSafe(
		{
			action: "update",
			resourceType: "worker_queue",
			resourceId: workerId ?? "all",
			after: { workerId: workerId ?? "all", cancelledCount: count },
			context,
		},
		adminWorkerOperationsLog.logger,
	);

	return { count };
}
