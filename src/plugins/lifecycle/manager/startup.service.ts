import { sweepAbandonedPluginPackageDirectories } from "@/plugins/catalog/plugin-package/plugin-package-temp.utils";
import { seedDisabledStatuses } from "./disabled.service";
import type { PluginManagerState } from "./state.utils";

/**
 * Removes the package staging copies a dead process left in the tasks folder. Advisory like the
 * integrity check below: a failed sweep is logged and boot continues.
 */
async function sweepAbandonedPluginPackages(state: PluginManagerState): Promise<void> {
	try {
		await sweepAbandonedPluginPackageDirectories();
	} catch (error) {
		state.logger.error("Failed to sweep abandoned plugin package directories", error);
	}
}

/** Removes the staging directories a dead process left beside the installed packages. Advisory, like the sweep above. */
async function reconcileAbandonedStaging(state: PluginManagerState): Promise<void> {
	try {
		await state.installer.reconcileAbandonedStaging();
	} catch (error) {
		state.logger.error("Failed to reconcile abandoned plugin staging directories", error);
	}
}

/**
 * Advisory integrity check against `plugins.lock.json` (only installer-managed
 * plugins have lockfile entries). Never blocks boot: a package edited
 * out-of-band (a plugin directory refreshed by hand) or a lockfile written
 * under an older hash scheme is reconciled by rewriting the stale record, so
 * the mismatch is reported once instead of spamming every startup.
 */
async function verifyInstalledPlugins(state: PluginManagerState): Promise<void> {
	try {
		const refreshed = await state.installer.refreshIntegrity();
		state.integrityIssues.clear();
		for (const pluginId of refreshed) state.integrityIssues.add(pluginId);
		if (refreshed.length > 0) {
			state.logger.warn("Plugin integrity changed — lockfile records refreshed", { plugins: refreshed });
		}
	} catch (error) {
		state.logger.error("Plugin integrity verification failed", error);
	}
}

/** Boot: sweep dead staging, verify the packages, seed the disabled plugins, then load everything that is enabled. */
export async function loadInstalledPlugins(state: PluginManagerState): Promise<void> {
	// awaits: sequential — staging is swept, then plugins are verified, seeded, and loaded: each step needs the one before it
	await sweepAbandonedPluginPackages(state);
	await reconcileAbandonedStaging(state);
	await verifyInstalledPlugins(state);
	await seedDisabledStatuses(state);
	await state.loader.loadAll();
}
