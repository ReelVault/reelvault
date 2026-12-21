import { SERVER_DISCOVERY_DEFAULT_PORT } from "@reelvault/sdk/common";

import { defineSettings, SystemSettingsCreator } from "@/config/system-settings.utils";

const creator = SystemSettingsCreator("network");

/**
 * LAN discovery: a UDP listener that answers the discovery probe. The socket is bound at boot, so a change takes effect after a restart.
 * Ports below 1024 need privileges the server does not have.
 */
export const DISCOVERY_SETTINGS_DEFINITIONS = defineSettings(
	creator.boolean("discovery.enabled", true, { onChange: { class: "restart" } }),
	creator.number("discovery.port", 1024, 65_535, SERVER_DISCOVERY_DEFAULT_PORT, { onChange: { class: "restart" } }),
);
