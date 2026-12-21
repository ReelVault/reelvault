import type { PluginStatus } from "@reelvault/sdk/plugin";

import type { InstalledPlugin, InstalledPluginRecord } from "@/plugins/lifecycle/plugin.installer";
import { loadPluginManifest } from "@/plugins/lifecycle/plugin.manifest";
import { errorMessage } from "@/utils/errors/domain.errors";

import { disabledStatus, type PluginManagerState } from "./state.utils";

/**
 * Seeds each installed plugin's CSP choice into the registry from the lockfile.
 * The disabled flag itself needs no seed: the status reader derives it from
 * the lockfile on every read.
 */
export async function seedCspDisabledPlugins(state: PluginManagerState): Promise<void> {
	let installed: InstalledPlugin[] = [];
	try {
		installed = await state.installer.list();
	} catch (error) {
		state.logger.warn("Plugin CSP seeding skipped — lockfile unreadable", { error: errorMessage(error) });

		return;
	}

	for (const { id, record } of installed) {
		// The admin's CSP choice applies whether or not the plugin is enabled.
		state.registry.setCspDisabled(id, record.cspDisabled === true);
	}
}

/** Status of a lockfile-disabled plugin: from its manifest when readable, otherwise from the lockfile identity. */
export async function disabledStatusFromRecord(
	state: PluginManagerState,
	pluginId: string,
	record: InstalledPluginRecord,
): Promise<PluginStatus> {
	return (
		(await statusFromManifest(state, pluginId, record.directory)) ??
		disabledStatus({ id: pluginId, name: pluginId, version: record.version })
	);
}

/**
 * Status of a plugin that is installed but not loaded, read from its manifest on disk.
 * Undefined when the manifest is unreadable or belongs to another plugin.
 */
export async function statusFromManifest(
	state: PluginManagerState,
	pluginId: string,
	directoryName: string,
): Promise<PluginStatus | undefined> {
	try {
		const manifest = await loadPluginManifest(state.config.resolvePluginDirectory(directoryName));
		if (manifest.id !== pluginId) return undefined;

		return disabledStatus(manifest);
	} catch {
		return undefined;
	}
}
