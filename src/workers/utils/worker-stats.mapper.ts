import type { WorkerJob as WorkerJobContract, WorkerOperation as WorkerOperationContract, WorkerQueueStats } from "@reelvault/sdk/common";
import type { WorkerItemStats, WorkerItemSummary } from "@/repositories/workers/worker-jobs.types";
import type { StoredScanProgress } from "@/repositories/workers/worker-operation/scan-progress.types";
import type { WorkerOperation } from "@/repositories/workers/worker-operation.types";
import { publicStoredErrorCode } from "@/utils/errors/domain.errors";
import { safeParseJson } from "@/utils/text/json.utils";
import { pickDefined } from "@/utils/types/type.utils";

export function toJobContract(item: WorkerItemSummary, dependsOnTaskIds: string[] = []): WorkerJobContract {
	return {
		id: item.id,
		workerId: item.workerId,
		dependsOnTaskIds: item.dependsOnJobId ? [item.dependsOnJobId] : dependsOnTaskIds,
		status: item.status,
		priority: item.priority,
		attempts: item.attempts,
		maxAttempts: item.maxAttempts,
		progressPercent: item.progressPercent,
		failure: null,
		runAt: item.runAt.toISOString(),
		createdAt: item.createdAt.toISOString(),
		updatedAt: item.updatedAt.toISOString(),
		...pickDefined({
			operationId: item.operationId,
			dedupeKey: item.dedupeKey,
			referenceType: item.referenceType,
			referenceId: item.referenceId,
			runnerId: item.runnerId,
			result: item.result ? safeParseJson(item.result) : undefined,
			error: publicStoredErrorCode(item.error, "worker.execution_failed"),
			startedAt: item.startedAt?.toISOString(),
			completedAt: item.completedAt?.toISOString(),
		}),
	};
}

export function applyStats(stats: WorkerQueueStats, row: WorkerItemStats): void {
	switch (row.status) {
		case "pending":
			stats.waiting = row.count;
			break;
		case "running":
			stats.active = row.count;
			break;
		case "completed":
			stats.completed = row.count;
			break;
		case "failed":
			stats.failed = row.count;
			break;
		case "cancelled":
			break;
		default:
			break;
	}
}

export function toOperationContract(operation: WorkerOperation): WorkerOperationContract & StoredScanProgress {
	return {
		id: operation.id,
		type: operation.type,
		status: operation.status,
		cancelRequested: operation.cancelRequested,
		scanPhase: operation.scanPhase,
		totalFiles: operation.totalFiles,
		analyzedFiles: operation.analyzedFiles,
		changedFiles: operation.changedFiles,
		skippedFiles: operation.skippedFiles,
		failedFiles: operation.failedFiles,
		totalItems: operation.totalItems,
		pendingItems: operation.pendingItems,
		runningItems: operation.runningItems,
		completedItems: operation.completedItems,
		failedItems: operation.failedItems,
		cancelledItems: operation.cancelledItems,
		progressPercent: operation.progressPercent,
		etaMs: operation.etaMs,
		createdAt: operation.createdAt.toISOString(),
		updatedAt: operation.updatedAt.toISOString(),
		...pickDefined({
			referenceType: operation.referenceType,
			referenceId: operation.referenceId,
			error: publicStoredErrorCode(operation.error, "worker.execution_failed"),
			startedAt: operation.startedAt?.toISOString(),
			completedAt: operation.completedAt?.toISOString(),
		}),
	};
}
