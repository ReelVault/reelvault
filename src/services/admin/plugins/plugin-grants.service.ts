import type { ActionDecision, Permission, PluginGrantStatus, PluginGrantView } from "@reelvault/sdk/common";
import type { PluginCapabilityName } from "@reelvault/sdk/plugin";

import { pluginManager } from "@/plugins/lifecycle/plugin.manager";
import { adminLog } from "@/services/admin/admin.logger";
import { recordUpdateAudit } from "@/services/admin/audit/admin-audit.service";
import type { AdminAuditContext } from "@/services/admin/audit/audit-context.types";
import { type PluginConsent, type PluginGrant, pluginGrantsService, pluginPermissionsHash } from "@/services/plugins/plugin-grants.service";
import { DomainError } from "@/utils/errors/domain.errors";
import { isNotNullish } from "@/utils/types/type.utils";

function approveDecision(consent: PluginConsent, canManage: boolean): ActionDecision {
	if (!canManage) return { allowed: false, code: "permission.denied" };
	if (consent.apiVersion !== 2) return { allowed: false, code: "plugin.api_version_unsupported" };

	return { allowed: true };
}

function revokeDecision(consent: PluginConsent, canManage: boolean, hasActiveGrant: boolean): ActionDecision {
	if (!canManage) return { allowed: false, code: "permission.denied" };
	if (consent.apiVersion !== 2) return { allowed: false, code: "plugin.api_version_unsupported" };
	if (!hasActiveGrant) return { allowed: false, code: "plugin.consent_not_granted" };

	return { allowed: true };
}

/** Legacy v1 plugins are auto-granted on load; approving or revoking them would be undone by the next load. */
function assertV2Consent(consent: PluginConsent): void {
	if (consent.apiVersion === 2) return;

	throw new DomainError("validation", `Plugin ${consent.pluginId} uses the legacy apiVersion 1 grant model`, {
		code: "plugin.api_version_unsupported",
		params: { version: consent.apiVersion },
	});
}

/** A revoked grant stays revoked; a hash mismatch still needs a fresh approval. */
function statusOf(consent: PluginConsent, grant: PluginGrant | null | undefined): PluginGrantStatus {
	if (!grant) return consent.apiVersion === 2 ? "consent_required" : "legacy";
	if (grant.revokedAt !== null) return "revoked";
	if (grant.permissionsHash !== pluginPermissionsHash(consent)) return "outdated";
	if (grant.legacy) return "legacy";

	return "granted";
}

/** The subset of the hashed consent scope exposed in the admin view. */
export interface PluginGrantScopeView {
	hosts: string[];
	quotas: Record<string, number>;
	routes: Array<{ method: string; path: string; access: string }>;
	providers: Array<{ id: string; kind: string }>;
	operations: Array<{ id: string; phase: string; priority?: number }>;
	csp: Record<string, string[]>;
}

type PluginGrantViewWithScope = PluginGrantView & { scope?: PluginGrantScopeView };

function viewScopeOf(consent: PluginConsent): PluginGrantScopeView {
	const scope = consent.scope;

	return {
		hosts: [...(scope?.hosts ?? [])],
		quotas: { ...scope?.quotas },
		routes: (scope?.routes ?? []).map((route) => ({ method: route.method, path: route.path, access: route.access })),
		providers: (scope?.providers ?? []).map((provider) => ({ id: provider.id, kind: provider.kind })),
		operations: (scope?.operations ?? []).map((operation) =>
			operation.priority === undefined
				? { id: operation.id, phase: operation.phase }
				: { id: operation.id, phase: operation.phase, priority: operation.priority },
		),
		csp: Object.fromEntries(Object.entries(scope?.csp ?? {}).map(([directive, values]) => [directive, [...values]])),
	};
}

function viewOf(
	consent: PluginConsent,
	grant: PluginGrant | null | undefined,
	permissions: readonly Permission[] | undefined,
): PluginGrantViewWithScope {
	const canManage = permissions?.includes("plugin.manage") ?? false;
	const status = statusOf(consent, grant);
	const hasActiveGrant = isNotNullish(grant) && grant.revokedAt === null;

	return {
		pluginId: consent.pluginId,
		apiVersion: consent.apiVersion,
		capabilities: [...consent.capabilities],
		permissions: consent.permissions.map((permission) => ({ name: permission.name, reason: permission.reason })),
		scope: viewScopeOf(consent),
		currentHash: pluginPermissionsHash(consent),
		status,
		grant: grant ?? null,
		actions: {
			approve: approveDecision(consent, canManage),
			revoke: revokeDecision(consent, canManage, hasActiveGrant),
		},
	};
}

/** What the manifest asks for and what consent is stored, with the hash the admin must approve. */
export async function getPluginGrant(pluginId: string, permissions?: readonly Permission[]): Promise<PluginGrantViewWithScope> {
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
): Promise<PluginGrantViewWithScope> {
	const consent = await pluginManager.getDeclaredConsent(pluginId);
	assertV2Consent(consent);
	const before = (await pluginGrantsService.findByPluginId(pluginId)) ?? null;
	const grant = await pluginGrantsService.approve(consent, approvedBy, capabilities);
	auditGrant(pluginId, before, grant, context);
	await pluginManager.reload(pluginId);

	return viewOf(consent, grant, context?.permissions);
}

/** Revokes consent and unloads the plugin so a running instance keeps no granted capabilities. */
export async function revokePluginGrant(pluginId: string, context?: AdminAuditContext): Promise<PluginGrantViewWithScope> {
	const [consent, before] = await Promise.all([pluginManager.getDeclaredConsent(pluginId), pluginGrantsService.findByPluginId(pluginId)]);
	assertV2Consent(consent);
	await pluginGrantsService.revoke(pluginId);
	const after = (await pluginGrantsService.findByPluginId(pluginId)) ?? null;
	auditGrant(pluginId, before ?? null, after, context);
	await pluginManager.unload(pluginId);

	return viewOf(consent, after, context?.permissions);
}
