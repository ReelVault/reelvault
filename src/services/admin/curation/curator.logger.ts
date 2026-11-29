import { createLogger } from "@/utils/logger.utils";
import type { SafeExecuteContext } from "@/utils/safe-execute.utils";

/** The name and logger the curator use cases report through. */
export const curatorLog: SafeExecuteContext = { serviceName: "CuratorService", logger: createLogger("CuratorService") };
