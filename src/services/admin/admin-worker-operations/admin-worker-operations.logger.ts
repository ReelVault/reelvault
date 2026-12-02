import { createLogger } from "@/utils/logger.utils";
import type { SafeExecuteContext } from "@/utils/safe-execute.utils";

/** The name and logger every admin worker-operations use case reports through. */
export const adminWorkerOperationsLog: SafeExecuteContext = {
	serviceName: "AdminWorkerOperationsService",
	logger: createLogger("AdminWorkerOperationsService"),
};
