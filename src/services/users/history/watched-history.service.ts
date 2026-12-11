import { getInsights, getWrapped } from "@/services/users/watched-history/insights.service";
import { clear, clearCache, getAll, isWatched } from "@/services/users/watched-history/reads.service";
import { sync } from "@/services/users/watched-history/sync.service";
import { watchedHistoryLog } from "@/services/users/watched-history/watched-history.logger";

export const watchedHistoryService = {
	serviceName: "WatchedHistoryService",
	logger: watchedHistoryLog.logger,

	clearCache,
	getAll,
	sync,
	getInsights,
	getWrapped,
	isWatched,
	clear,
};
