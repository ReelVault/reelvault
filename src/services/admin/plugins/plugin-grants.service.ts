import type { ActionDecision, ErrorCode, Permission } from "@reelvault/sdk/common";
import type { PluginCapabilityName, PluginPermission } from "@reelvault/sdk/plugin";
import { pluginManager } from "@/plugins/lifecycle/plugin.manager";
import { adminLog } from "@/services/admin/admin.logger";
import { recordUpdateAudit } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { type PluginConsent, type PluginGrant, pluginGrantsService, pluginPermissionsHash } from "@/services/plugins/plugin-grants.service";
import { isNotNullish } from "@/utils/types/type.utils";

export type PluginGrantStatus = "granted" | "legacy" | "consent_required" | "outdated" | "revoked";

export interface PluginGrantView {
	pluginId: string;
	apiVersion: 1 | 2;
	capabilities: PluginCapabilityName[];
	permissions: PluginPermission[];
	currentHash: string;
	status: PluginGrantStatus;
	grant: PluginGrant | null;
	actions: { approve: ActionDecision; revoke: ActionDecision };
}

function decision(allowed: boolean, code?: ErrorCode): ActionDecision {
	return allowed ? { allowed: true } : { allowed: false, code: code ?? "permission.denied" };
}

/** A revoked grant stays revoked; a hash mismatch still needs a fresh approval. */
function statusOf(consent: PluginConsent, grant: PluginGrant | null | undefined): PluginGrantStatus {
	if (!grant) return consent.apiVersion === 2 ? "consent_required" : "legacy";
	if (grant.revokedAt !== null) return "revoked";
	if (grant.permissionsHash !== pluginPermissionsHash(consent)) return "outdated";
	if (grant.legacy) return "legacy";

	return "granted";
}

function viewOf(
	consent: PluginConsent,
	grant: PluginGrant | null | undefined,
	permissions: readonly Permission[] | undefined,
): PluginGrantView {
	const canManage = permissions?.includes("plugin.manage") ?? false;
	const status = statusOf(consent, grant);
	const hasActiveGrant = isNotNullish(grant) && grant.revokedAt === null;

	return {
		pluginId: consent.pluginId,
		apiVersion: consent.apiVersion,
		capabilities: [...consent.capabilities],
		permissions: consent.permissions.map((permission) => ({ name: permission.name, reason: permission.reason })),
		currentHash: pluginPermissionsHash(consent),
		status,
		grant: grant ?? null,
		actions: {
			approve: decision(canManage, canManage ? undefined : "permission.denied"),
			revoke: decision(canManage && hasActiveGrant, canManage && !hasActiveGrant ? "plugin.consent_not_granted" : "permission.denied"),
		},
	};
}

/** What the manifest asks for and what consent is stored, with the hash the admin must approve. */
export async function getPluginGrant(pluginId: string, permissions?: readonly Permission[]): Promise<PluginGrantView> {
	const [consent, grant] = await Promise.all([pluginManager.getDeclaredConsent(pluginId), pluginGrantsService.findByPluginId(pluginId)]);

	return viewOf(consent, grant, permissions);
}

/** Compact audit snapshot; permission reasons stay in the grant response, not in the audit log. */
function grantSnapshot(grant: PluginGrant | null): object | null {
	return grant
		? { permissionsHash: grant.permissionsHash, capabilities: grant.capabilities, legacy: grant.legacy, revokedAt: grant.revokedAt }
		: null;
}

function auditGrant(pluginId: string, before: PluginGrant | null, after: PluginGrant | null, context?: AdminAuditContext): void {
	recordUpdateAudit(adminLog.logger, {
		resourceType: "plugin_grant",
		resourceId: pluginId,
		before: grantSnapshot(before),
		after: grantSnapshot(after),
		context,
	});
}

/** Approves the selected capabilities, reloads the plugin and records who granted them. */
export async function approvePluginGrant(
	pluginId: string,
	approvedBy: string,
	capabilities: readonly PluginCapabilityName[] | undefined,
	context?: AdminAuditContext,
): Promise<PluginGrantView> {
	const consent = await pluginManager.getDeclaredConsent(pluginId);
	const before = (await pluginGrantsService.findByPluginId(pluginId)) ?? null;
	const grant = await pluginGrantsService.approve(consent, approvedBy, capabilities);
	auditGrant(pluginId, before, grant, context);
	await pluginManager.reload(pluginId);

	return viewOf(consent, grant, context?.permissions);
}

/** Revokes consent and unloads the plugin so a running instance keeps no granted capabilities. */
export async function revokePluginGrant(pluginId: string, context?: AdminAuditContext): Promise<PluginGrantView> {
	// awaits: sequential — the before snapshot is read before consent is withdrawn
	const [consent, before] = await Promise.all([pluginManager.getDeclaredConsent(pluginId), pluginGrantsService.findByPluginId(pluginId)]);
	await pluginGrantsService.revoke(pluginId);
	const after = (await pluginGrantsService.findByPluginId(pluginId)) ?? null;
	auditGrant(pluginId, before ?? null, after, context);
	await pluginManager.unload(pluginId);

	return viewOf(consent, after, context?.permissions);
}
