import { bootConfig } from "./boot.config";
import { liveSettings } from "./live.config";

/**
 * Server Configuration (legacy composite).
 *
 * The public surface is split by lifetime: `bootConfig` holds the values
 * frozen once per process (environment anchors and restart-required settings)
 * and `liveSettings` holds everything read live through the settings store.
 * Existing callers keep reading `serverConfig`, whose shape is unchanged; new
 * code picks the surface that matches the setting's declared lifetime.
 */
export const serverConfig = {
	...liveSettings,
	discovery: bootConfig.discovery,
	session: bootConfig.session,
};
