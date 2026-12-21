import type { InstallCatalogPluginResponse, PluginConfigDetails } from "@reelvault/sdk/common";
import type { PluginManifest, PluginRuntime, PluginStatus, SubtitleProvider, SubtitleProviderStatus } from "@reelvault/sdk/plugin";

import { serverConfig } from "@/config/server/server.config";
import type { PluginScopeRuntimeContributions } from "@/plugins/lifecycle/host/plugin.scope";
import { PluginLockfileStore } from "@/plugins/lifecycle/installer/lockfile.store";
import { selectPluginIsolation } from "@/plugins/lifecycle/plugin-isolation.policy";
import { PluginConfig } from "@/plugins/lifecycle/plugin.config";
import { PluginInstaller } from "@/plugins/lifecycle/plugin.installer";
import { PluginLoader } from "@/plugins/lifecycle/plugin.loader";
import { loadPluginManifest } from "@/plugins/lifecycle/plugin.manifest";
import { pluginRegistry } from "@/plugins/lifecycle/plugin.registry";
import { pluginNotFoundError } from "@/plugins/shared/plugin.errors";
import { consentFromManifestForPlugin, type PluginConsent } from "@/services/plugins/plugin-grants.service";
import { KeyedMutex } from "@/utils/async/concurrency.utils";
import { directoryExists } from "@/utils/filesystem/directory.utils";
import { createLogger } from "@/utils/logging/logger.utils";

import { getPluginConfigDetails, loadStoredConfig, writePluginConfig } from "./config.service";
import { loadPlugin, reloadAllPlugins, reloadPlugin, setPluginEnabled, uninstallPlugin, unloadPlugin } from "./lifecycle.service";
import { getPackageDetails, type PluginPackageDetails } from "./package.reader";
import { loadInstalledPlugins } from "./startup.service";
import { pluginDirectoryOf, type PluginManagerState, runLifecycle } from "./state.utils";
import { getStatus } from "./status.reader";
import { installFromDirectory } from "./upgrade.service";

export class PluginManager {
	private readonly state: PluginManagerState;

	constructor(lockfileStore: PluginLockfileStore = new PluginLockfileStore(serverConfig.paths.plugins)) {
		const config = new PluginConfig();
		const registry = pluginRegistry;
		const pluginsDirectory = serverConfig.paths.plugins;
		const integrityIssues = new Set<string>();
		const integrityVerified = new Set<string>();
		const loader = new PluginLoader(
			config,
			registry,
			pluginsDirectory,
			lockfileStore,
			{
				issues: integrityIssues,
				verified: integrityVerified,
			},
			// The recovery of a failed worker unloads the plugin under the shared lifecycle lock.
			selectPluginIsolation,
			(work) => runLifecycle(this.state, work),
		);
		this.state = {
			logger: createLogger("PluginManager"),
			config,
			registry,
			loader,
			installer: new PluginInstaller(pluginsDirectory, lockfileStore),
			lockfileStore,
			lifecycleMutex: new KeyedMutex(),
			integrityIssues,
			integrityVerified,
			lifecycleTimedOut: false,
		};
	}

	async loadPlugins(): Promise<void> {
		await loadInstalledPlugins(this.state);
	}

	/**
	 * Persists the enabled/disabled state and (un)loads under one lock; see {@link setPluginEnabled}.
	 */
	async setEnabled(pluginId: string, enabled: boolean): Promise<void> {
		await setPluginEnabled(this.state, pluginId, enabled);
	}

	/** Full reload: unload every plugin first, then load them again. */
	async reloadAll(): Promise<void> {
		await reloadAllPlugins(this.state);
	}

	/**
	 * Resolves a plugin id to its on-disk directory name (used for serving plugin statics).
	 * An enabled plugin answers from the loader's directory index (see
	 * `getLoadedDirectoryName` for the hand-edited-lockfile window); anything
	 * else resolves through the lockfile as before.
	 */
	async getPluginDirectoryName(pluginId: string): Promise<string | undefined> {
		return (await this.state.loader.getLoadedDirectoryName(pluginId)) ?? (await this.state.loader.findDirectoryNameForPluginId(pluginId));
	}

	/** What the admin view shows about a plugin's package, beyond its runtime status. */
	async getPackageDetails(pluginId: string): Promise<PluginPackageDetails> {
		return await getPackageDetails(this.state, pluginId);
	}

	/** The permissions a plugin currently asks for, from its loaded manifest or from disk. */
	async getDeclaredConsent(pluginId: string): Promise<PluginConsent> {
		const manifest = await this.getManifest(pluginId);

		return await consentFromManifestForPlugin(manifest, await pluginDirectoryOf(this.state, pluginId));
	}

	/**
	 * The plugin's manifest: the loaded one, or the one on disk for a disabled or
	 * failed plugin. An id that is neither loaded nor installed is a not-found.
	 */
	async getManifest(pluginId: string): Promise<PluginManifest> {
		const loaded = this.state.registry.get(pluginId);
		if (loaded) return loaded.manifest;

		const directory = await pluginDirectoryOf(this.state, pluginId);
		if (!(await directoryExists(directory))) throw pluginNotFoundError(pluginId);

		const manifest = await loadPluginManifest(directory);
		if (manifest.id !== pluginId) throw pluginNotFoundError(pluginId);

		return manifest;
	}

	/** What the plugin's scope registered during setup, or undefined while it is not loaded. */
	getRuntimeContributions(pluginId: string): PluginScopeRuntimeContributions | undefined {
		return this.state.loader.getRuntimeContributions(pluginId);
	}

	async load(pluginName: string): Promise<void> {
		await loadPlugin(this.state, pluginName);
	}

	async reload(pluginId: string): Promise<void> {
		await reloadPlugin(this.state, pluginId);
	}

	async unload(pluginId: string): Promise<void> {
		await unloadPlugin(this.state, pluginId);
	}

	/** Admin choice: keep the installed version or allow catalog updates again. Persisted. */
	async setPluginPinned(pluginId: string, pinned: boolean): Promise<void> {
		// Serialize with installs: an install snapshots the record and would
		// otherwise overwrite a flag written in its read-modify-write window.
		await runLifecycle(this.state, async () => {
			await this.state.installer.setPinned(pluginId, pinned);
		});
	}

	/** Admin choice: refuse or allow the CSP sources the plugin declares. Persisted and applied at once. */
	async setPluginCspDisabled(pluginId: string, disabled: boolean): Promise<void> {
		await runLifecycle(this.state, async () => {
			await this.state.installer.setCspDisabled(pluginId, disabled);
		});
		this.state.registry.setCspDisabled(pluginId, disabled);
	}

	async uninstall(pluginId: string): Promise<void> {
		await uninstallPlugin(this.state, pluginId);
	}

	/**
	 * Installs (or upgrades) a plugin package from an unpacked directory and brings
	 * the plugin to the state it should be in; see {@link installFromDirectory}.
	 */
	async installFromDirectory(sourceDirectory: string, options: { source?: string }): Promise<InstallCatalogPluginResponse> {
		return await installFromDirectory(this.state, sourceDirectory, options);
	}

	/** Installer-managed plugins, including disabled and currently-unloaded ones. */
	async getInstalledRecords() {
		return await this.state.installer.list();
	}

	async shutdown(): Promise<void> {
		await this.state.loader.unloadAll();
	}

	getPlugin(id: string): PluginRuntime | undefined {
		return this.state.registry.get(id);
	}

	async getStatus(): Promise<PluginStatus[]> {
		return await getStatus(this.state);
	}

	getSubtitleProviders(): SubtitleProvider[] {
		return this.state.registry.getSubtitleProviders();
	}

	getSubtitleProviderStatus(): SubtitleProviderStatus[] {
		return this.state.registry.getSubtitleProviderStatus();
	}

	getSubtitleProvider(providerId: string): SubtitleProvider | undefined {
		return this.state.registry.getSubtitleProvider(providerId);
	}

	async getPluginConfigDetails(pluginId: string): Promise<PluginConfigDetails> {
		return await getPluginConfigDetails(this.state, pluginId);
	}

	/**
	 * Restores the defaults for `keys` (every stored value when omitted) by removing them from the
	 * stored config. Goes through the same validation as a save, so a reset that would leave a
	 * required field blank is refused.
	 */
	async resetPluginConfig(pluginId: string, keys?: readonly string[]): Promise<PluginConfigDetails> {
		const existing = await loadStoredConfig(this.state, pluginId);

		return await this.savePluginConfig(pluginId, {}, { remove: keys ?? Object.keys(existing) });
	}

	async savePluginConfig(
		pluginId: string,
		updatedConfig: Record<string, unknown>,
		options: { remove?: readonly string[] } = {},
	): Promise<PluginConfigDetails> {
		await writePluginConfig(this.state, pluginId, updatedConfig, options.remove ?? []);

		return await this.getPluginConfigDetails(pluginId);
	}
}
