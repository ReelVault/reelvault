import { recordAuditSafe } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { workerService } from "@/workers/worker.service";

import { adminWorkerOperationsLog } from "./admin-worker-operations.logger";

export async function purgeHistory(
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
			adminWorkerOperationsLog.logger,
		);
	}

	return {
		success: true,
		dryRun: options.dryRun === true,
		deletedJobsCount: result.deletedJobsCount,
		deletedOperationsCount: result.deletedOperationsCount,
	};
}
