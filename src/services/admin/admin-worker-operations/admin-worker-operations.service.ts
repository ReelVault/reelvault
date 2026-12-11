import { adminWorkerOperationsLog } from "./admin-worker-operations.logger";
import {
	cancelAllOperations,
	cancelItem,
	cancelOperation,
	cancelPendingItems,
	resumeOperation,
	retryItem,
	runWorker,
	runWorkerCategory,
	setScheduleEnabled,
	updateWorkerTriggers,
} from "./control.service";
import { purgeHistory } from "./purge.service";
import {
	getItem,
	getItems,
	getOperation,
	getOperationItems,
	getOperations,
	getStats,
	getWatchdogState,
	getWorkerSummaries,
	previewCancelAllOperations,
	previewCancelPendingItems,
} from "./reads.service";

export const adminWorkerOperationsService = {
	serviceName: "AdminWorkerOperationsService",
	logger: adminWorkerOperationsLog.logger,

	getWorkerSummaries,
	getWatchdogState,

	runWorker,
	runWorkerCategory,
	updateWorkerTriggers,
	setScheduleEnabled,

	getItems,
	getItem,
	getStats,
	getOperation,
	getOperations,
	getOperationItems,

	cancelOperation,
	resumeOperation,
	previewCancelPendingItems,
	previewCancelAllOperations,
	cancelAllOperations,
	cancelItem,
	retryItem,
	cancelPendingItems,
	purgeHistory,
};
