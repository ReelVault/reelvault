import { discoverConfig } from "./discover.config";
import { libraryConfig } from "./library.config";
import { platformConfig } from "./platform.config";
import { pluginConfig } from "./plugins.config";
import { resourceConfig } from "./resources.config";
import { streamingConfig } from "./streaming.config";
import { workerConfig } from "./workers.config";

/**
 * Live-lifetime configuration: values read through the settings store on every
 * access, so an administrator change applies immediately. This is the surface
 * new code reads for non-restart settings; `bootConfig` is the surface for the
 * restart-required ones, and `serverConfig` is the legacy composite of the two.
 *
 * Getters only — capturing a value into a module-scope constant freezes it for
 * the life of the process, which is exactly the bug this split exists to make
 * visible: a live value must be read at each use site.
 *
 * The one boot value reachable here is `stream.hlsSegmentDurationSeconds`,
 * kept only because the legacy `serverConfig.stream` section's shape includes
 * it; it delegates to `bootConfig` and new code reads it there.
 */
export const liveSettings = {
	discover: discoverConfig,
	...resourceConfig,
	...streamingConfig,
	...libraryConfig,
	...workerConfig,
	...pluginConfig,
	...platformConfig,
};
