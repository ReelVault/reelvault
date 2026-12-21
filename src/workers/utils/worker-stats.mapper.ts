import type { WorkerJob as WorkerJobContract, WorkerOperation as WorkerOperationContract, WorkerQueueStats } from "@reelvault/sdk/common";

import type { WorkerItemStats, WorkerItemSummary } from "@/repositories/workers/worker-jobs.types";
import type { WorkerOperation } from "@/repositories/workers/worker-operation.types";
import type { StoredScanProgress } from "@/repositories/workers/worker-operation/scan-progress.types";
import { publicStoredErrorCode } from "@/utils/errors/domain.errors";
import { safeParseJson } from "@/utils/text/json.utils";
import { isNotNullish } from "@/utils/types/type.utils";

export function toJobContract(item: WorkerItemSummary, dependsOnTaskIds: string[] = []): WorkerJobContract {
	const contract: WorkerJobContract = {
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
	};
	// Direct conditional reads keep the contract's key order and omit nullish
	// fields exactly like the pickDefined block they replace.
	if (isNotNullish(item.operationId)) contract.operationId = item.operationId;
	if (isNotNullish(item.dedupeKey)) contract.dedupeKey = item.dedupeKey;
	if (isNotNullish(item.referenceType)) contract.referenceType = item.referenceType;
	if (isNotNullish(item.referenceId)) contract.referenceId = item.referenceId;
	if (isNotNullish(item.runnerId)) contract.runnerId = item.runnerId;
	if (item.result) {
		const result = safeParseJson(item.result);
		if (isNotNullish(result)) contract.result = result;
	}
	const error = publicStoredErrorCode(item.error, "worker.execution_failed");
	if (error !== undefined) contract.error = error;
	if (item.startedAt) contract.startedAt = item.startedAt.toISOString();
	if (item.completedAt) contract.completedAt = item.completedAt.toISOString();

	return contract;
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
	const contract: WorkerOperationContract & StoredScanProgress = {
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
	};
	if (isNotNullish(operation.referenceType)) contract.referenceType = operation.referenceType;
	if (isNotNullish(operation.referenceId)) contract.referenceId = operation.referenceId;
	const error = publicStoredErrorCode(operation.error, "worker.execution_failed");
	if (error !== undefined) contract.error = error;
	if (operation.startedAt) contract.startedAt = operation.startedAt.toISOString();
	if (operation.completedAt) contract.completedAt = operation.completedAt.toISOString();

	return contract;
}
