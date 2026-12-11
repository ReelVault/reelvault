import { MINUTE } from "@/config/server/server.constants";
import { throwIfAborted } from "@/utils/async/cancellation.utils";
import { defineMaintenanceWorker } from "@/workers/utils/maintenance-worker.utils";

/**
 * Daily bounded cleanup of downloads whose media file was fully watched at least
 * `downloads.autoDeleteWatchedDays` ago. Pinned and active jobs are left alone.
 */
export const downloadsAutoDeleteWorker = defineMaintenanceWorker({
	id: "downloads-auto-delete",
	category: "file_cleanup",
	timeoutMs: MINUTE,
	trigger: { id: "downloads-auto-delete-daily", type: "daily", timeOfDay: "03:00" },
	name: "Auto-delete watched downloads",
	description: "Removes finished downloads that were watched at least the configured number of days ago.",
	run: async ({ signal }) => {
		throwIfAborted(signal);
		const { downloadsService } = await import("@/modules/downloads/downloads.service");

		return await downloadsService.sweepAutoDeleteWatched();
	},
});
