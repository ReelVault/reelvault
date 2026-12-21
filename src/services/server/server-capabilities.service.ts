import type { ServerCapabilities } from "@reelvault/sdk/common";

import { serverConfig } from "@/config/server/server.config";
import { discoveryService } from "@/system/discovery.service";

export const serverCapabilitiesService = {
	/**
	 * Read live, so a setting change shows on the next request without a restart. `discovery` is the listener's own state, because the
	 * socket is bound at boot: a switched-on setting whose port is taken is not an advertised feature.
	 */
	get(): ServerCapabilities {
		return {
			trickplay: serverConfig.trickplay.enabled,
			downloads: serverConfig.downloads.enabled,
			cast: serverConfig.cast.enabled,
			discovery: discoveryService.isListening(),
		};
	},
};
