import type { AdminDashboardViewResponse, AdminStats, Permission } from "@reelvault/sdk/common";
import { adminLog } from "@/services/admin/admin.logger";
import { adminLogsService } from "@/services/admin/admin-logs/admin-logs.service";
import { adminAuditService } from "@/services/admin/audit/admin-audit.service";
import { librariesService } from "@/services/libraries/libraries.service";
import { buildUpdateStatus } from "@/services/updates/update-status.service";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";
import { workerService } from "@/workers/worker.service";

/**
 * Composite view for the admin dashboard page: reads update status first,
 * then fans out the five dashboard reads behind one request.
 */
export async function dashboardView(
	loadStats: () => Promise<AdminStats>,
	permissions?: readonly Permission[],
): Promise<AdminDashboardViewResponse> {
	return await runSafely(adminLog, "dashboardView", async () => {
		// awaits: sequential — update status composes first, then the dashboard data reads fan out
		const update = await buildUpdateStatus(false, permissions);

		const [stats, libraries, operations, audit, logs] = await Promise.all([
			loadStats(),
			librariesService.getAll({ limit: 50 }),
			workerService.listOperations({ page: 1, limit: 8 }),
			adminAuditService.getAll({ page: 1, limit: 6 }),
			adminLogsService.getLogs({ level: "warn,error,fatal", limit: 6 }),
		]);

		return {
			stats,
			// The SDK dashboard contract predates local videos; report them as movies there.
			libraries: libraries.data.map((library) => ({
				...library,
				type: library.type === "tv_shows" ? "tv_shows" : "movies",
			})),
			operations,
			audit,
			logs,
			update,
		};
	});
}
