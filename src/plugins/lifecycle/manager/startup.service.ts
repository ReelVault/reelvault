import { sweepAbandonedPluginPackageDirectories } from "@/plugins/catalog/plugin-package/plugin-package-temp.utils";

import { seedCspDisabledPlugins } from "./disabled.service";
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
 * Advisory integrity check against `plugins.lock.json` for the plugins the loader will
 * not load at boot: enabled packages are verified by the loader as it loads them, so
 * only disabled ones (which never reach the loader) are hashed here. Read-only — a
 * mismatch is reported through the log and `integrityOk`, and the lockfile record is
 * never rewritten to accept the changed bytes. Never blocks boot.
 */
async function verifyInstalledPlugins(state: PluginManagerState): Promise<void> {
	try {
		const disabledIds = (await state.installer.list()).filter((entry) => entry.record.disabled === true).map((entry) => entry.id);
		if (disabledIds.length === 0) return;

		const mismatched = new Set(await state.installer.checkIntegrity(disabledIds));
		for (const pluginId of disabledIds) {
			if (mismatched.has(pluginId)) {
				state.integrityIssues.add(pluginId);
				state.integrityVerified.delete(pluginId);
			} else {
				state.integrityIssues.delete(pluginId);
				state.integrityVerified.add(pluginId);
			}
		}
		if (mismatched.size > 0) {
			state.logger.warn("Installed plugin packages do not match their lockfile integrity records", {
				plugins: [...mismatched].toSorted((left, right) => left.localeCompare(right)),
			});
		}
	} catch (error) {
		state.logger.error("Plugin integrity verification failed", error);
	}
}

/** Boot: sweep dead staging, verify the packages, seed the CSP choices, then load everything that is enabled. */
export async function loadInstalledPlugins(state: PluginManagerState): Promise<void> {
	// awaits: sequential — staging is swept, then plugins are verified, seeded, and loaded: each step needs the one before it
	await sweepAbandonedPluginPackages(state);
	await reconcileAbandonedStaging(state);
	await verifyInstalledPlugins(state);
	await seedCspDisabledPlugins(state);
	await state.loader.loadAll();
}
