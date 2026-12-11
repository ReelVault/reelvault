import type { PluginCapabilityName, PluginManifest, PluginPermission } from "@reelvault/sdk/plugin";
import { createHash } from "@/utils/crypto/crypto.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { type PluginGrantRow, type PluginGrantValues, pluginGrantData } from "./plugin-data.service";

/** Actor recorded on the legacy grants v1 plugins receive without an admin decision. */
export const LEGACY_APPROVER = "legacy";

/**
 * The manifest declarations that widen what a granted capability can reach.
 * They are derived from the manifest, never accepted from an approval request.
 */
export interface PluginConsentScope {
	hosts: readonly string[];
	quotas: Readonly<Record<string, number>>;
	routes: ReadonlyArray<{ method: string; path: string; access: string }>;
	providers: ReadonlyArray<{ id: string; kind: string }>;
	operations: ReadonlyArray<{ id: string; phase: string; priority?: number | undefined }>;
	csp: Readonly<Record<string, readonly string[]>>;
}

/** The manifest declarations an administrator consents to. */
export interface PluginConsent {
	pluginId: string;
	apiVersion: 1 | 2;
	capabilities: readonly PluginCapabilityName[];
	permissions: readonly PluginPermission[];
	scope?: PluginConsentScope | undefined;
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

function definedEntries<T>(record: Readonly<Record<string, T | undefined>>): Record<string, T> {
	const result: Record<string, T> = {};
	for (const [key, value] of Object.entries(record)) {
		if (value !== undefined) result[key] = value;
	}

	return result;
}

export function consentFromManifest(manifest: PluginManifest): PluginConsent {
	const contributes = manifest.contributes ?? {};
	const quotas = definedEntries<number>(manifest.quotas ?? {});
	const csp = definedEntries<readonly string[]>(manifest.csp ?? {});
	return {
		pluginId: manifest.id,
		apiVersion: manifest.apiVersion ?? 1,
		capabilities: manifest.capabilities,
		permissions: manifest.permissions ?? [],
		scope: {
			hosts: manifest.hosts ?? [],
			quotas,
			routes: contributes.routes ?? [],
			providers: contributes.providers ?? [],
			operations: contributes.operations ?? [],
			csp,
		},
	};
}

const EMPTY_SCOPE: PluginConsentScope = { hosts: [], quotas: {}, routes: [], providers: [], operations: [], csp: {} };

function sortedEntries<T>(record: Readonly<Record<string, T>>): Array<[string, T]> {
	return Object.entries(record).toSorted(([left], [right]) => left.localeCompare(right));
}

/** Canonical, order-independent form of the scope the administrator approved. */
function canonicalScope(scope: PluginConsentScope): Record<string, unknown> {
	return {
		hosts: [...scope.hosts].toSorted(),
		quotas: Object.fromEntries(sortedEntries(scope.quotas)),
		routes: [...scope.routes]
			.map((route) => ({ method: route.method, path: route.path, access: route.access }))
			.toSorted((left, right) => left.method.localeCompare(right.method) || left.path.localeCompare(right.path)),
		providers: [...scope.providers]
			.map((provider) => ({ id: provider.id, kind: provider.kind }))
			.toSorted((left, right) => left.id.localeCompare(right.id) || left.kind.localeCompare(right.kind)),
		operations: [...scope.operations]
			.map((operation) => ({ id: operation.id, phase: operation.phase, priority: operation.priority ?? null }))
			.toSorted((left, right) => left.id.localeCompare(right.id) || left.phase.localeCompare(right.phase)),
		csp: Object.fromEntries(sortedEntries(scope.csp).map(([key, values]) => [key, [...values].toSorted()])),
	};
}

/**
 * Stable fingerprint of the declarations, not of the stored grant. Order does
 * not matter; a changed capability, permission, host, route, provider, operation
 * or CSP source does. The API version is included so a legacy auto-grant cannot
 * carry consent over to v2.
 */
export function pluginPermissionsHash(consent: PluginConsent): string {
	const declarations = {
		apiVersion: consent.apiVersion,
		capabilities: [...consent.capabilities].toSorted(),
		permissions: consent.permissions
			.map((permission) => ({ name: permission.name, reason: permission.reason }))
			.toSorted((left, right) => left.name.localeCompare(right.name) || left.reason.localeCompare(right.reason)),
		scope: canonicalScope(consent.scope ?? EMPTY_SCOPE),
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
