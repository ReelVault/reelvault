import { createLogger } from "@/utils/logger.utils";
import type { SafeExecuteContext } from "@/utils/safe-execute.utils";

/** The name and logger every watched-history use case reports through. */
export const watchedHistoryLog: SafeExecuteContext = {
	serviceName: "WatchedHistoryService",
	logger: createLogger("WatchedHistoryService"),
};
