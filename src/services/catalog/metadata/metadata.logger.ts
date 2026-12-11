import { createLogger } from "@/utils/logging/logger.utils";
import type { SafeExecuteContext } from "@/utils/safe-execute/safe-execute.utils";

/** The name and logger the metadata use cases report through. */
export const metadataLog: SafeExecuteContext = { serviceName: "MetadataService", logger: createLogger("MetadataService") };
