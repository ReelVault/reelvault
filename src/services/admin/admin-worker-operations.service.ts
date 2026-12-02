import { adminWorkerOperationsLog } from "./admin-worker-operations/admin-worker-operations.logger";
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
} from "./admin-worker-operations/control.service";
import { purgeHistory } from "./admin-worker-operations/purge.service";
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
} from "./admin-worker-operations/reads.service";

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
