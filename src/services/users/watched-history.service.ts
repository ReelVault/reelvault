import { getInsights, getWrapped } from "./watched-history/insights.service";
import { clear, clearCache, getAll, isWatched } from "./watched-history/reads.service";
import { sync } from "./watched-history/sync.service";
import { watchedHistoryLog } from "./watched-history/watched-history.logger";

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
