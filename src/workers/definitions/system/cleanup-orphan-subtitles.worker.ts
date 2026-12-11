import { cleanupOrphanSubtitleCaches } from "@/modules/subtitles/files/subtitle-cache-cleanup.service";
import { defineMaintenanceWorker } from "@/workers/utils/maintenance-worker.utils";

export const cleanupOrphanSubtitlesWorker = defineMaintenanceWorker({
	id: "clean-up-orphan-subtitles",
	category: "file_cleanup",
	timeoutMs: 120_000,
	trigger: { id: "clean-orphan-subtitles-daily", type: "daily", timeOfDay: "03:45" },
	run: async ({ signal }) => {
		const { deletedCount } = await cleanupOrphanSubtitleCaches({ signal });

		return { success: true, deleted: deletedCount };
	},
});
