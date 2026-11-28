import { createLogger } from "@/utils/logger.utils";
import type { SafeExecuteContext } from "@/utils/safe-execute.utils";

/** One reporting context for the orphan-sidecar detector and its admin actions. */
export const orphanSidecarsLog: SafeExecuteContext = {
	serviceName: "OrphanSidecarsService",
	logger: createLogger("OrphanSidecarsService"),
};
