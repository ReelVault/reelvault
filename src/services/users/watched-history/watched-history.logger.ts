import { createLogger } from "@/utils/logging/logger.utils";
import type { SafeExecuteContext } from "@/utils/safe-execute/safe-execute.utils";

/** The name and logger every watched-history use case reports through. */
export const watchedHistoryLog: SafeExecuteContext = {
	serviceName: "WatchedHistoryService",
	logger: createLogger("WatchedHistoryService"),
};
