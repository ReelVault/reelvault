import { PLUGIN_PROVIDER_KIND_RECORDS, type PluginContributions, type PluginManifest } from "@reelvault/sdk/plugin";

import { DomainError } from "@/utils/errors/domain.errors";

/** What one plugin actually registered during setup; the manifest declares what it may register. */
export interface RuntimeContributions {
	routes: ReadonlyArray<{ method: string; path: string; access: string }>;
	events: readonly string[];
	jobs: readonly string[];
	operations: ReadonlyArray<{ id: string; phase: string }>;
	providers: ReadonlyArray<{ id: string; kind: string }>;
	services: ReadonlyArray<{ id: string; version: string }>;
}

/**
 * Provider kinds reconciled against runtime registrations: every
 * non-deprecated SDK kind except `notification`. Deprecated
 * `search`/`discovery` have no host registration yet, and notification
 * channels register through the separate `notificationChannel` capability,
 * so those manifest entries stay consent metadata rather than a
 * reconciliation target.
 */
const RECONCILED_PROVIDER_KINDS: ReadonlySet<string> = new Set(
	PLUGIN_PROVIDER_KIND_RECORDS.filter((record) => !("deprecated" in record) && record.value !== "notification").map(
		(record) => record.value,
	),
);

function routeKeys(routes: ReadonlyArray<{ method: string; path: string; access: string }>): string[] {
	return routes.map((route) => `${route.method.toUpperCase()} ${route.path} ${route.access}`);
}

function operationKeys(operations: ReadonlyArray<{ id: string; phase: string }>): string[] {
	return operations.map((operation) => `${operation.id}:${operation.phase}`);
}

function providerKeys(providers: ReadonlyArray<{ id: string; kind: string }>): string[] {
	return providers.map((provider) => `${provider.kind}:${provider.id}`);
}

function serviceKeys(services: ReadonlyArray<{ id: string; version: string }>): string[] {
	return services.map((service) => `${service.id}@${service.version}`);
}

/** Both directions must agree: a declared entry exists, and no undeclared entry was registered. */
function assertSameSet(pluginId: string, kind: string, declared: readonly string[], registered: readonly string[]): void {
	const declaredSet = new Set(declared);
	const registeredSet = new Set(registered);
	const missing = [...declaredSet].filter((entry) => !registeredSet.has(entry)).length;
	const undeclared = [...registeredSet].filter((entry) => !declaredSet.has(entry)).length;
	if (missing === 0 && undeclared === 0) return;

	throw new DomainError("validation", `Plugin ${pluginId} registrations do not match its manifest contributions`, {
		code: "plugin.contributions_mismatch",
		params: { plugin: pluginId, kind, missing, undeclared },
	});
}

function declaredProviders(contributions: PluginContributions): ReadonlyArray<{ id: string; kind: string }> | undefined {
	if (contributions.providers === undefined) return undefined;

	return contributions.providers.filter((provider) => RECONCILED_PROVIDER_KINDS.has(provider.kind));
}

/**
 * Checks a manifest that opts into declarative contributions against what the
 * plugin registered during setup. Only keys the manifest actually declares are
 * checked, so plugins without `contributes` keep loading unchanged.
 */
export function assertRuntimeContributions(manifest: Pick<PluginManifest, "id" | "contributes">, runtime: RuntimeContributions): void {
	const contributions = manifest.contributes;
	if (!contributions) return;

	if (contributions.routes !== undefined) {
		assertSameSet(manifest.id, "routes", routeKeys(contributions.routes), routeKeys(runtime.routes));
	}

	if (contributions.events !== undefined) {
		assertSameSet(manifest.id, "events", contributions.events, runtime.events);
	}

	if (contributions.jobs !== undefined) {
		assertSameSet(manifest.id, "jobs", contributions.jobs, runtime.jobs);
	}

	if (contributions.operations !== undefined) {
		assertSameSet(
			manifest.id,
			"operations",
			contributions.operations.map((operation) => `${operation.id}:${operation.phase}`),
			operationKeys(runtime.operations),
		);
	}

	const providers = declaredProviders(contributions);
	if (providers !== undefined) {
		assertSameSet(manifest.id, "providers", providerKeys(providers), providerKeys(runtime.providers));
	}

	if (contributions.services !== undefined) {
		assertSameSet(manifest.id, "services", serviceKeys(contributions.services), serviceKeys(runtime.services));
	}
}
