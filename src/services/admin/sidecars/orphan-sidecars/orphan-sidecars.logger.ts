import { createLogger } from "@/utils/logging/logger.utils";
import type { SafeExecuteContext } from "@/utils/safe-execute/safe-execute.utils";

/** One reporting context for the orphan-sidecar detector and its admin actions. */
export const orphanSidecarsLog: SafeExecuteContext = {
	serviceName: "OrphanSidecarsService",
	logger: createLogger("OrphanSidecarsService"),
};
