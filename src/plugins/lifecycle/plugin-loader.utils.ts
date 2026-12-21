import type { ConfigDefinition, PluginManifest, PluginRuntime, ReelVaultPlugin } from "@reelvault/sdk/plugin";

import { pluginAuthProviderBus } from "@/system/extensions/plugin.auth-providers";
import { pluginServicesBus } from "@/system/extensions/plugin.services";
import { DomainError } from "@/utils/errors/domain.errors";

import type { PluginScope } from "./host/plugin.scope";
import type { RuntimeContributions } from "./manifest/plugin-contributions.validator";
import type { loadPluginManifest } from "./plugin.manifest";

export type LoadedPluginManifest = Awaited<ReturnType<typeof loadPluginManifest>>;

/** Runtime record for a plugin whose setup() has finished, before it is registered. */
export function buildPluginRuntime(
	manifest: LoadedPluginManifest,
	plugin: ReelVaultPlugin,
	configDefinition: ConfigDefinition | undefined,
	scope: PluginScope,
): PluginRuntime {
	return {
		manifest,
		plugin,
		...(configDefinition ? { configDefinition } : {}),
		state: "initialized",
		providerIds: scope.getProviderIds(),
		subtitleProviderIds: scope.getSubtitleProviderIds(),
		analyzerIds: scope.getAnalyzerIds(),
		jobNames: scope.getJobNames(),
	};
}

export function isReelVaultPlugin(value: unknown): value is ReelVaultPlugin {
	return typeof value === "object" && value !== null && "setup" in value && typeof value.setup === "function";
}

/** The scope snapshot plus the bus-level kinds it does not track (services register on the shared bus). */
type RegisteredContributions = Omit<RuntimeContributions, "providers" | "services"> &
	Partial<Pick<RuntimeContributions, "providers" | "services">>;

/**
 * Runtime contributions the manifest reconciliation compares: the scope's own
 * registrations plus the auth providers and services registered on the shared
 * buses. A bus list is only read for a key the manifest declares, so a manifest
 * without `contributes` (or without those keys) never pays for listing them.
 */
export function withSharedContributions(
	manifest: Pick<PluginManifest, "id" | "contributes">,
	registered: RegisteredContributions,
): RuntimeContributions {
	const contributes = manifest.contributes;
	let providers = registered.providers ?? [];
	let services = registered.services ?? [];

	if (contributes) {
		if (contributes.providers !== undefined) {
			providers = [
				...providers,
				...pluginAuthProviderBus
					.list()
					.filter((provider) => provider.pluginId === manifest.id)
					.map((provider) => ({ id: provider.id, kind: "auth" })),
			];
		}
		if (contributes.services !== undefined) {
			services = pluginServicesBus
				.list()
				.filter((service) => service.pluginId === manifest.id)
				.map((service) => ({ id: service.id, version: service.version }));
		}
	}

	return { ...registered, providers, services };
}

/** Preserves Error identity and gives exotic lifecycle throws a translatable failure code. */
export function toLifecycleError(error: unknown): Error {
	if (error instanceof Error) return error;

	return new DomainError("internal", "Plugin lifecycle hook failed", { code: "plugin.lifecycle_failed", cause: error });
}
