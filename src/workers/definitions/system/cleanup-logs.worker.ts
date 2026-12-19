import { MINUTE } from "@/config/server/server.constants";
import { adminLogsService } from "@/services/admin/admin-logs/admin-logs.service";
import { defineMaintenanceWorker } from "@/workers/utils/maintenance-worker.utils";

export const cleanupLogsWorker = defineMaintenanceWorker({
	id: "clean-up-logs",
	category: "file_cleanup",
	timeoutMs: MINUTE,
	trigger: { id: "clean-logs-daily", type: "daily", timeOfDay: "03:00" },
	run: async ({ signal }) => {
		// awaits: sequential — old archives are compressed before retention decides what stays
		const compressed = await adminLogsService.compressOldLogArchives(signal);
		const result = await adminLogsService.purgeOldLogs(undefined, undefined, signal);

		return {
			success: true,
			...result,
			compressedLogsCount: compressed.compressedCount,
			compressedLogsFreedBytes: compressed.freedBytes,
		};
	},
});
