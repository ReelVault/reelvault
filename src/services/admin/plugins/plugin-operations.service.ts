import type {
	ActionDecision,
	ErrorCode,
	Permission,
	PluginOperationStatsEntry,
	PluginOperationStatsView,
	ResetPluginOperationBody,
} from "@reelvault/sdk/common";

import { adminLog } from "@/services/admin/admin.logger";
import { recordUpdateAudit } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { pluginOperationBus } from "@/system/extensions/plugin.operations";
import { DomainError } from "@/utils/errors/domain.errors";

/** Upper bound of one response; the kernel itself already caps tracked plugin/operation pairs. */
export const MAX_REPORTED_OPERATION_STATS = 256;

function decision(allowed: boolean, code?: ErrorCode): ActionDecision {
	return allowed ? { allowed: true } : { allowed: false, code: code ?? "permission.denied" };
}

function resetDecision(permissions: readonly Permission[] | undefined): ActionDecision {
	const canManage = permissions?.includes("plugin.manage") ?? false;

	return decision(canManage, canManage ? undefined : "permission.denied");
}

/** Snapshot of the in-memory counters since boot, ordered so the response is stable and never unbounded. */
function snapshot(pluginId?: string): PluginOperationStatsEntry[] {
	const tracked = pluginOperationBus.getStats();
	const stats = pluginId === undefined ? tracked : tracked.filter((entry) => entry.pluginId === pluginId);

	return stats
		.toSorted(
			(left, right) =>
				left.pluginId.localeCompare(right.pluginId) ||
				left.operation.localeCompare(right.operation) ||
				left.phase.localeCompare(right.phase),
		)
		.slice(0, MAX_REPORTED_OPERATION_STATS)
		.map((entry) => {
			const { lastFailureAt, ...rest } = entry;

			return { ...rest, lastFailureAtMs: lastFailureAt };
		});
}

/** The kernel exposes in-memory counters only: a restart clears them, nothing is persisted. */
export function getPluginOperationStats(pluginId?: string, permissions?: readonly Permission[]): PluginOperationStatsView {
	return { stats: snapshot(pluginId), actions: { reset: resetDecision(permissions) } };
}

/** Clears the plugin's circuits (or one operation's) and audits the counters before and after. */
export function resetPluginOperationCircuits(
	pluginId: string,
	body: ResetPluginOperationBody,
	context?: AdminAuditContext,
): PluginOperationStatsView {
	const permissions = context?.permissions;
	if (!(permissions?.includes("plugin.manage") ?? false)) {
		throw new DomainError("forbidden", `Not allowed to reset operation circuits for ${pluginId}`, {
			code: "plugin.operations_reset_denied",
			params: { pluginId },
		});
	}

	const before = snapshot(pluginId);
	pluginOperationBus.resetCircuit(pluginId, body.operation);
	const after = snapshot(pluginId);
	recordUpdateAudit(adminLog.logger, {
		resourceType: "plugin_operations",
		resourceId: pluginId,
		before,
		after: { operation: body.operation ?? null, stats: after },
		context,
	});

	return { stats: after, actions: { reset: resetDecision(permissions) } };
}
