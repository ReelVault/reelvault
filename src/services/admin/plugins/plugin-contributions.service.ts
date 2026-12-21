import type { PluginContributionsView } from "@reelvault/sdk/common";
import type { PluginManifest } from "@reelvault/sdk/plugin";

import { getPluginHttpQuotaUsage } from "@/plugins/capabilities/plugin.http";
import type { PluginScopeRuntimeContributions } from "@/plugins/lifecycle/host/plugin.scope";
import { pluginManager } from "@/plugins/lifecycle/plugin.manager";
import { pluginBlobData, pluginStorageData } from "@/services/plugins/plugin-data.service";
import { pluginAccessBus } from "@/system/extensions/plugin.access";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { pluginHookBus } from "@/system/extensions/plugin.hooks";
import { pluginServicesBus } from "@/system/extensions/plugin.services";

type DeclaredContributions = PluginContributionsView["declared"];
type RuntimeContributions = PluginContributionsView["runtime"];
type PluginQuotasView = PluginContributionsView["quotas"];

/**
 * The manifest's declarative contributions. Hooks and access policies are
 * runtime-only kinds the manifest cannot declare, so they stay empty here.
 */
function declaredContributions(manifest: PluginManifest): DeclaredContributions {
	const contributions = manifest.contributes;

	return {
		routes: (contributions?.routes ?? []).map((route) => ({ method: route.method, path: route.path, access: route.access })),
		events: [...(contributions?.events ?? [])],
		jobs: [...(contributions?.jobs ?? [])],
		operations: (contributions?.operations ?? []).map((operation) => ({ id: operation.id, phase: operation.phase })),
		providers: (contributions?.providers ?? []).map((provider) => ({ id: provider.id, kind: provider.kind })),
		services: (contributions?.services ?? []).map((service) => ({ id: service.id, version: service.version })),
		hooks: [],
		accessPolicies: [],
	};
}

/**
 * What the plugin registered while it was loaded: the scope's snapshot for the
 * registration kinds it records, plus the live buses for the kinds it does not
 * (events, hooks, access policies, services). Only names and public descriptors
 * are reported — never a handler, a candidate or a service implementation.
 */
function runtimeContributions(pluginId: string, registered: PluginScopeRuntimeContributions | undefined): RuntimeContributions {
	return {
		routes: (registered?.routes ?? []).map((route) => ({ ...route })),
		events: pluginEventBus.listEventNames(pluginId),
		jobs: [...(registered?.jobs ?? [])],
		operations: (registered?.operations ?? []).map((operation) => ({ ...operation })),
		providers: (registered?.providers ?? []).map((provider) => ({ ...provider })),
		services: pluginServicesBus
			.list()
			.filter((service) => service.pluginId === pluginId)
			.map((service) => ({ id: service.id, version: service.version })),
		hooks: pluginHookBus.listHookNames(pluginId),
		accessPolicies: pluginAccessBus.listPolicyIds(pluginId),
	};
}

/** Key-value entries and blobs share one storage allowance, so the view reports their sum. */
async function storageBytesOf(pluginId: string): Promise<number> {
	const [entryBytes, blobBytes] = await Promise.all([
		pluginStorageData.sumValueBytesByPlugin(pluginId),
		pluginBlobData.sumSizeByPlugin(pluginId),
	]);

	return entryBytes + blobBytes;
}

/** The manifest's limits in the view's shape; a limit the manifest omits stays omitted. */
function declaredQuotas(quotas: PluginManifest["quotas"]): PluginQuotasView["declared"] {
	if (!quotas) return undefined;

	return {
		...(quotas.storageBytes === undefined ? {} : { storageBytes: quotas.storageBytes }),
		...(quotas.httpRequestsPerMinute === undefined ? {} : { httpRequestsPerMinute: quotas.httpRequestsPerMinute }),
		...(quotas.cpuMsPerCall === undefined ? {} : { cpuMsPerCall: quotas.cpuMsPerCall }),
		...(quotas.memoryBytes === undefined ? {} : { memoryBytes: quotas.memoryBytes }),
	};
}

/** Declared ceilings plus the live use measured against them. */
async function quotaView(pluginId: string, manifest: PluginManifest): Promise<PluginQuotasView> {
	const storageBytes = await storageBytesOf(pluginId);
	const http = getPluginHttpQuotaUsage(pluginId, manifest.quotas?.httpRequestsPerMinute);
	const declared = declaredQuotas(manifest.quotas);

	return {
		...(declared === undefined ? {} : { declared }),
		usage: {
			storageBytes,
			httpRequests: http.requests,
			...(http.resetSeconds === undefined ? {} : { httpResetSeconds: http.resetSeconds }),
		},
	};
}

/**
 * Read-only admin view of one plugin: what its manifest declares, what the
 * runtime actually registered, and how much of its quotas it uses. The manifest
 * is read from disk for a disabled or unloaded plugin; an id that is neither
 * loaded nor installed is a not-found. Configuration values and secrets are
 * never part of the view.
 */
export async function getPluginContributions(pluginId: string): Promise<PluginContributionsView> {
	const manifest = await pluginManager.getManifest(pluginId);

	return {
		declared: declaredContributions(manifest),
		runtime: runtimeContributions(pluginId, pluginManager.getRuntimeContributions(pluginId)),
		quotas: await quotaView(pluginId, manifest),
	};
}
