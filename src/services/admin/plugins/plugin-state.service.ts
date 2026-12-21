import {
	isErrorCode,
	type Permission,
	type PluginAdminStatus,
	type PluginBulkStateBody,
	type PluginBulkStateResult,
} from "@reelvault/sdk/common";

import { pluginManager } from "@/plugins/lifecycle/plugin.manager";
import { adminLog } from "@/services/admin/admin.logger";
import { recordUpdateAudit } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { pluginAdminService } from "@/services/plugins/plugin-admin.service";
import { DomainError, publicErrorCode } from "@/utils/errors/domain.errors";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";

type PluginAction = "enable" | "disable" | "reload";

const PLUGIN_ACTIONS: Record<
	PluginAction,
	(pluginId: string, permissions?: readonly Permission[]) => Promise<PluginAdminStatus | undefined>
> = {
	enable: (pluginId, permissions) => pluginAdminService.enable(pluginId, permissions),
	disable: (pluginId, permissions) => pluginAdminService.disable(pluginId, permissions),
	reload: (pluginId, permissions) => pluginAdminService.reload(pluginId, permissions),
};

/** The plugin's status, or the not-found error every plugin action reports when the plugin is not loaded. */
function requirePlugin(plugin: PluginAdminStatus | null | undefined, pluginId: string): PluginAdminStatus {
	if (!plugin) throw new DomainError("not_found", `Plugin not found: ${pluginId}`, { code: "plugin.not_found" });

	return plugin;
}

export async function getPluginStatus(pluginId: string, permissions?: readonly Permission[]): Promise<PluginAdminStatus> {
	return requirePlugin(await pluginAdminService.get(pluginId, permissions), pluginId);
}

/** Enables or disables several plugins. Each one is attempted on its own, so one failure does not stop the rest. */
export async function setPluginsEnabled(body: PluginBulkStateBody, context?: AdminAuditContext): Promise<PluginBulkStateResult> {
	return await runSafely(adminLog, "setPluginsEnabled", async () => {
		const results: PluginBulkStateResult["results"] = [];
		for (const pluginId of body.ids) {
			try {
				await pluginManager.setEnabled(pluginId, body.patch.enabled);
				results.push({ id: pluginId, status: "ok" });
			} catch (error) {
				results.push({
					id: pluginId,
					status: "error",
					error: publicErrorCode(error),
					...(error instanceof DomainError && isErrorCode(error.code) ? { code: error.code } : {}),
				});
			}
		}

		recordUpdateAudit(adminLog.logger, {
			resourceType: "plugins",
			after: {
				action: body.patch.enabled ? "bulk_enable" : "bulk_disable",
				pluginIds: body.ids,
				failed: results.filter((result) => result.status === "error").map((result) => result.id),
			},
			context,
		});

		const failed = results.filter((result) => result.status === "error").length;

		return { dryRun: false, summary: { ok: results.length - failed, failed, skipped: 0 }, results };
	});
}

/**
 * Admin choice on the installed package (`pinned`, `cspDisabled`): `apply` writes the flag, and the audit
 * entry records its value before and after.
 */
async function setPackageFlag(
	change: { pluginId: string; flag: "pinned" | "cspDisabled"; value: boolean; apply: () => Promise<void> },
	context?: AdminAuditContext,
): Promise<PluginAdminStatus> {
	const { pluginId, flag, value, apply } = change;
	// awaits: sequential — the before snapshot is read before the state changes
	const before = await pluginManager.getPackageDetails(pluginId);
	await apply();
	recordUpdateAudit(adminLog.logger, {
		resourceType: "plugin",
		resourceId: pluginId,
		before: { [flag]: before[flag] === true },
		after: { [flag]: value },
		context,
	});

	return await getPluginStatus(pluginId, context?.permissions);
}

/** Admin choice: keep the installed version (`pinned: true`) or allow catalog updates again. */
export async function setPluginPinned(pluginId: string, pinned: boolean, context?: AdminAuditContext): Promise<PluginAdminStatus> {
	return await runSafely(adminLog, "setPluginPinned", () =>
		setPackageFlag({ pluginId, flag: "pinned", value: pinned, apply: () => pluginManager.setPluginPinned(pluginId, pinned) }, context),
	);
}

/** Admin choice: allow (`enabled: true`) or refuse the CSP sources the plugin's manifest declares. */
export async function setPluginCspEnabled(pluginId: string, enabled: boolean, context?: AdminAuditContext): Promise<PluginAdminStatus> {
	return await runSafely(adminLog, "setPluginCspEnabled", () =>
		setPackageFlag(
			{ pluginId, flag: "cspDisabled", value: !enabled, apply: () => pluginManager.setPluginCspDisabled(pluginId, !enabled) },
			context,
		),
	);
}

export async function changePluginStatus(action: PluginAction, pluginId: string, context?: AdminAuditContext): Promise<PluginAdminStatus> {
	const plugin = requirePlugin(await PLUGIN_ACTIONS[action](pluginId, context?.permissions), pluginId);

	recordUpdateAudit(adminLog.logger, {
		resourceType: "plugin",
		resourceId: pluginId,
		after: { status: action === "reload" ? "reloaded" : action, plugin },
		context,
	});

	return plugin;
}

export async function reloadAllPlugins(context?: AdminAuditContext): Promise<PluginAdminStatus[]> {
	// awaits: sequential — the list is read after the plugins reload
	await pluginManager.reloadAll();
	const result = await pluginAdminService.list(context?.permissions);
	recordUpdateAudit(adminLog.logger, {
		resourceType: "plugins",
		after: { action: "reload_all", total: result.length },
		context,
	});

	return result;
}
