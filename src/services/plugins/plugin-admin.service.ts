import { isErrorCode, type Permission, type PluginAdminStatus } from "@reelvault/sdk/common";
import type { PluginStatus } from "@reelvault/sdk/plugin";

import { pluginCatalogService } from "@/plugins/catalog/plugin-catalog.service";
import { pluginManager } from "@/plugins/lifecycle/plugin.manager";
import { pluginRegistry } from "@/plugins/lifecycle/plugin.registry";
import { isRestartRecommended } from "@/plugins/lifecycle/plugin.status";
import { pluginActions } from "@/services/auth/permissions/admin-actions.service";

/**
 * Admin use cases over the plugin lifecycle. Mutations swallow the failure and
 * return the recorded post-action status: pluginManager persists the error
 * state on the plugin itself, which the admin UI renders.
 */
async function withAdminDetails(
	status: PluginStatus,
	updatable: ReadonlySet<string>,
	permissions?: readonly Permission[],
): Promise<PluginAdminStatus> {
	const details = await pluginManager.getPackageDetails(status.id);
	const { configReadError, ...packageDetails } = details;
	const reloadCount = pluginRegistry.getReloadCount(status.id);
	const view: PluginAdminStatus = {
		...status,
		...packageDetails,
		reloadCount,
		restartRecommended: isRestartRecommended(reloadCount),
		updateAvailable: updatable.has(status.id),
		...(configReadError !== undefined && isErrorCode(configReadError) ? { configReadError } : {}),
	};
	if (!permissions) return view;

	return { ...view, actions: pluginActions({ permissions, status: view }) };
}

async function findAdminStatus(pluginId: string, permissions?: readonly Permission[]): Promise<PluginAdminStatus | undefined> {
	const status = (await pluginManager.getStatus()).find((plugin) => plugin.id === pluginId);
	if (!status) return undefined;

	return await withAdminDetails(status, await pluginCatalogService.updatablePluginIds(), permissions);
}

/** Applies a lifecycle change, then reports the state the manager recorded even when the change failed. */
async function applyAndReadStatus(
	pluginId: string,
	apply: () => Promise<void>,
	permissions?: readonly Permission[],
): Promise<PluginAdminStatus | undefined> {
	try {
		await apply();
	} catch {
		// pluginManager records the failure on the plugin state returned below.
	}

	return await findAdminStatus(pluginId, permissions);
}

export const pluginAdminService = {
	async list(permissions?: readonly Permission[]): Promise<PluginAdminStatus[]> {
		const updatable = await pluginCatalogService.updatablePluginIds();

		return await Promise.all((await pluginManager.getStatus()).map((status) => withAdminDetails(status, updatable, permissions)));
	},

	get(pluginId: string, permissions?: readonly Permission[]): Promise<PluginAdminStatus | undefined> {
		return findAdminStatus(pluginId, permissions);
	},

	async reload(pluginId: string, permissions?: readonly Permission[]): Promise<PluginAdminStatus | undefined> {
		return await applyAndReadStatus(pluginId, async () => await pluginManager.reload(pluginId), permissions);
	},

	async enable(pluginId: string, permissions?: readonly Permission[]): Promise<PluginAdminStatus | undefined> {
		return await applyAndReadStatus(pluginId, async () => await pluginManager.setEnabled(pluginId, true), permissions);
	},

	async disable(pluginId: string, permissions?: readonly Permission[]): Promise<PluginAdminStatus | undefined> {
		return await applyAndReadStatus(pluginId, async () => await pluginManager.setEnabled(pluginId, false), permissions);
	},
};
