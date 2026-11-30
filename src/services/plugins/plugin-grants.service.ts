import type { PluginCapabilityName, PluginManifest, PluginPermission } from "@reelvault/sdk/plugin";
import { createHash } from "@/utils/crypto.utils";
import { DomainError } from "@/utils/domain.errors";
import { type PluginGrantRow, type PluginGrantValues, pluginGrantData } from "./plugin-data.service";

/** Actor recorded on the legacy grants v1 plugins receive without an admin decision. */
export const LEGACY_APPROVER = "legacy";

/** The manifest declarations an administrator consents to. */
export interface PluginConsent {
	pluginId: string;
	apiVersion: 1 | 2;
	capabilities: readonly PluginCapabilityName[];
	permissions: readonly PluginPermission[];
}

/** The stored grant in API-friendly form; dates are ISO strings and a null revoke means active. */
export interface PluginGrant {
	pluginId: string;
	capabilities: PluginCapabilityName[];
	permissionsHash: string;
	approvedAt: string;
	approvedBy: string;
	legacy: boolean;
	revokedAt: string | null;
}

export function consentFromManifest(manifest: PluginManifest): PluginConsent {
	return {
		pluginId: manifest.id,
		apiVersion: manifest.apiVersion ?? 1,
		capabilities: manifest.capabilities,
		permissions: manifest.permissions ?? [],
	};
}

/**
 * Stable fingerprint of the declarations, not of the stored grant. Order does
 * not matter; a changed capability, permission name or reason does. The API
 * version is included so a legacy auto-grant cannot carry consent over to v2.
 */
export function pluginPermissionsHash(consent: PluginConsent): string {
	const declarations = {
		apiVersion: consent.apiVersion,
		capabilities: [...consent.capabilities].toSorted(),
		permissions: consent.permissions
			.map((permission) => ({ name: permission.name, reason: permission.reason }))
			.toSorted((left, right) => left.name.localeCompare(right.name) || left.reason.localeCompare(right.reason)),
	};

	return createHash("sha256").update(JSON.stringify(declarations)).digest("hex");
}

function toGrant(values: PluginGrantValues): PluginGrant {
	return {
		pluginId: values.pluginId,
		capabilities: [...values.capabilities],
		permissionsHash: values.permissionsHash,
		approvedAt: values.approvedAt.toISOString(),
		approvedBy: values.approvedBy,
		legacy: values.legacy,
		revokedAt: values.revokedAt?.toISOString() ?? null,
	};
}

function grantValues(
	consent: PluginConsent,
	approvedBy: string,
	capabilities: readonly PluginCapabilityName[],
	legacy: boolean,
): PluginGrantValues {
	return {
		pluginId: consent.pluginId,
		capabilities: [...capabilities],
		permissionsHash: pluginPermissionsHash(consent),
		approvedAt: new Date(),
		approvedBy,
		legacy,
		revokedAt: null,
	};
}

/** Ensures the administrator only grants capabilities the manifest declares. */
function assertGrantable(consent: PluginConsent, capabilities: readonly PluginCapabilityName[]): void {
	const declared = new Set<string>(consent.capabilities);
	for (const capability of capabilities) {
		if (declared.has(capability)) continue;

		throw new DomainError("validation", `Plugin ${consent.pluginId} does not declare the capability '${capability}'`, {
			code: "plugin.grant_capability_invalid",
			params: { capability },
		});
	}
}

async function upsert(consent: PluginConsent, approvedBy: string, capabilities: readonly PluginCapabilityName[]): Promise<PluginGrant> {
	assertGrantable(consent, capabilities);
	const values = grantValues(consent, approvedBy, capabilities, false);
	await pluginGrantData.upsert(values);

	return toGrant(values);
}

async function findByPluginId(pluginId: string): Promise<PluginGrant | undefined> {
	const row: PluginGrantRow | undefined = await pluginGrantData.findByPluginId(pluginId);

	return row ? toGrant(row) : undefined;
}

export const pluginGrantsService = {
	findByPluginId,

	/** Replaces a grant row in full; every caller gets the same hash and timestamps. */
	upsert,

	/** Administrator approval of all declared capabilities, or of the subset they select. */
	async approve(
		consent: PluginConsent,
		approvedBy: string,
		capabilities: readonly PluginCapabilityName[] = consent.capabilities,
	): Promise<PluginGrant> {
		return await upsert(consent, approvedBy, capabilities);
	},

	/** v1 plugins have no permission model: their declared capabilities are granted on load. */
	async grantLegacy(consent: PluginConsent): Promise<PluginGrant> {
		const values = grantValues(consent, LEGACY_APPROVER, consent.capabilities, true);
		await pluginGrantData.upsert(values);

		return toGrant(values);
	},

	/** Revokes an active grant. The row stays so the admin can see when consent was withdrawn. */
	async revoke(pluginId: string): Promise<void> {
		await pluginGrantData.revoke(pluginId, new Date());
	},

	/** Removes the grant when a plugin is uninstalled. */
	async remove(pluginId: string): Promise<void> {
		await pluginGrantData.remove(pluginId);
	},
};
