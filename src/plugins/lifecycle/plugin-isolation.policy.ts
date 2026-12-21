import { systemSettingsStore } from "@/config/system-settings.store";

import type { PluginIsolationSelector } from "./plugin.loader";

/**
 * Hosting policy for plugin code. The administrator's `plugins.isolation`
 * setting decides whether a manifest may opt in at all; with the default
 * (`opt-in`) a plugin runs in a Worker only when its manifest declares
 * `isolation: "worker"`, and every other plugin stays in the server process.
 * A host that cannot run Workers leaves the setting at `in-process`.
 */
export const selectPluginIsolation: PluginIsolationSelector = (manifest) => {
	if (systemSettingsStore.get("plugins.isolation") === "in-process") return "in-process";

	return manifest.isolation === "worker" ? "worker" : "in-process";
};
