import { createLogger } from "@/utils/logging/logger.utils";
import type { SafeExecuteContext } from "@/utils/safe-execute/safe-execute.utils";

/** The name and logger every admin worker-operations use case reports through. */
export const adminWorkerOperationsLog: SafeExecuteContext = {
	serviceName: "AdminWorkerOperationsService",
	logger: createLogger("AdminWorkerOperationsService"),
};
