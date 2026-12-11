import { createLogger } from "@/utils/logging/logger.utils";
import type { SafeExecuteContext } from "@/utils/safe-execute/safe-execute.utils";

/** The name and logger the curator use cases report through. */
export const curatorLog: SafeExecuteContext = { serviceName: "CuratorService", logger: createLogger("CuratorService") };
