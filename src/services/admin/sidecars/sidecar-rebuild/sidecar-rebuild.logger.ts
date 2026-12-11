import { createLogger } from "@/utils/logging/logger.utils";
import type { SafeExecuteContext } from "@/utils/safe-execute/safe-execute.utils";

/** One reporting context for the admin sidecar dry runs, rebuilds and manual saves. */
export const sidecarRebuildLog: SafeExecuteContext = {
	serviceName: "SidecarRebuildService",
	logger: createLogger("SidecarRebuildService"),
};
