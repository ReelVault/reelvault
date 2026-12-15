import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
	type ConfigDefinition,
	isConfigDefinition,
	PLUGIN_ID_PATTERN,
	type PluginCapabilityName,
	type PluginLoadPhase,
	type PluginManifest,
	type ReelVaultPlugin,
} from "@reelvault/sdk/plugin";
import { serverConfig } from "@/config/server/server.config";
import { realtimeService } from "@/modules/realtime/realtime.service";
import { pluginArtifactsService } from "@/plugins/capabilities/plugin.artifacts";
import { pluginBlobsService } from "@/plugins/capabilities/plugin.blobs";
import { pluginStorageService } from "@/plugins/capabilities/plugin.storage";
import { resolvePluginDirectoryName } from "@/plugins/lifecycle/host/plugin-directory.resolver";
import { assertInstalledPluginDirectory, assertRecordedIntegrity } from "@/plugins/lifecycle/installer/checks.guard";
import { PluginLockfileStore } from "@/plugins/lifecycle/installer/lockfile.store";
import { consentFromManifest, pluginGrantsService, pluginPermissionsHash } from "@/services/plugins/plugin-grants.service";
import { pluginAccessBus } from "@/system/extensions/plugin.access";
import { pluginAuthProviderBus } from "@/system/extensions/plugin.auth-providers";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { pluginPlaybackBus } from "@/system/extensions/plugin.playback";
import { pluginServicesBus } from "@/system/extensions/plugin.services";
import { pluginWriteBus } from "@/system/extensions/plugin.write";
import { hasEntry } from "@/utils/array/array.utils";
import { mapConcurrent, withTimeout } from "@/utils/async/promise.utils";
import { DomainError, errorMessage } from "@/utils/errors/domain.errors";
import { directoryExists } from "@/utils/filesystem/directory.utils";
import { readJsonFile } from "@/utils/filesystem/file.utils";
import { isSubpath, resolveWithin } from "@/utils/filesystem/path.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { minServerVersionError } from "@/utils/release/semver.utils";
import { isRecord } from "@/utils/types/type.utils";
import { workerService } from "@/workers/worker.service";
import { PluginScope, type PluginScopeRuntimeContributions } from "./host/plugin.scope";
import { PluginDirectoryIndex } from "./host/plugin-directory.indexer";
import { createPluginHost } from "./host/plugin-host.factory";
import { assertRuntimeContributions } from "./manifest/plugin-contributions.validator";
import { validatePluginUiManifest } from "./manifest/ui.validator";
import type { PluginConfig } from "./plugin.config";
import { loadPluginManifest, resolvePluginEntry, resolvePluginUiSchemas, validatePluginConfig } from "./plugin.manifest";
import type { PluginRegistry } from "./plugin.registry";
import { PluginLoadBatches } from "./plugin-loader.batches";
import { planPluginLoads } from "./plugin-loader.graph";
import { buildPluginRuntime, isReelVaultPlugin, type LoadedPluginManifest, toLifecycleError } from "./plugin-loader.utils";
import { clearPluginRuntimes, materializePluginRuntime, pluginRuntimeRoot } from "./plugin-runtime.service";
import { ensurePluginSdkShim } from "./plugin-sdk-alias.utils";
import { filterDecorationsBySettings } from "./registry/ui-manifest.utils";

/** UI contributions are a small descriptor, not a place to stream a huge JSON document. */
const MAX_UI_MANIFEST_BYTES = 256 * 1024;

export class PluginLoader {
	readonly logger = createLogger("PluginLoader");
	private readonly config: PluginConfig;
	private readonly batches: PluginLoadBatches;
	private readonly registry: PluginRegistry;
	private readonly pluginsDirectory: string;
	private readonly runtimeRoot: string;
	private readonly directoryIndex = new PluginDirectoryIndex();
	private readonly pluginScopes = new Map<string, PluginScope>();
	/** The manager composition's lockfile store, shared with the installer: a write there clears the shared cache, so this loader never serves a size/mtime-colliding stale read. */
	private readonly lockfileStore: PluginLockfileStore;
	/** Load-time integrity verdicts (mismatched vs verified), shared with the manager's status reporting. */
	private readonly integrityState: { issues: Set<string>; verified: Set<string> };

	constructor(
		config: PluginConfig,
		registry: PluginRegistry,
		pluginsDirectory = serverConfig.paths.plugins,
		lockfileStore: PluginLockfileStore = new PluginLockfileStore(pluginsDirectory),
		integrityState?: { issues: Set<string>; verified: Set<string> },
	) {
		this.config = config;
		this.registry = registry;
		this.pluginsDirectory = pluginsDirectory;
		this.runtimeRoot = pluginRuntimeRoot(pluginsDirectory);
		this.lockfileStore = lockfileStore;
		this.integrityState = integrityState ?? { issues: new Set<string>(), verified: new Set<string>() };
		this.batches = new PluginLoadBatches({
			pluginsDirectory,
			registry,
			logger: this.logger,
			load: (name, manifest) => this.load(name, manifest),
		});
	}

	/** Materialised module-graph directory of a currently loaded plugin, if any. */
	getRuntimeDirectory(pluginId: string): string | undefined {
		return this.pluginScopes.get(pluginId)?.getRuntimeDirectory();
	}

	/** What the plugin's scope registered during setup, or undefined while it is not loaded. */
	getRuntimeContributions(pluginId: string): PluginScopeRuntimeContributions | undefined {
		return this.pluginScopes.get(pluginId)?.runtimeContributions();
	}

	/**
	 * The directory an enabled plugin was loaded from, from the id→directory index.
	 *
	 * The index entry is set when the plugin loads and dropped when it unloads, so
	 * while the plugin is enabled it names the directory the running code came
	 * from. Serving plugin UI assets from it skips the per-request lockfile stat
	 * {@link findDirectoryNameForPluginId} pays; the one existence check keeps a
	 * renamed or deleted directory on the lockfile path instead of serving a
	 * stale name. The window this opens is deliberate: a hand-edited lockfile
	 * (redirecting the id to another existing directory, or corrupt) changes
	 * what serving resolves only after the plugin reloads and re-indexes — loads
	 * and reloads keep resolving through the lockfile first.
	 */
	async getLoadedDirectoryName(pluginId: string): Promise<string | undefined> {
		if (this.registry.get(pluginId)?.state !== "enabled") return undefined;

		const indexed = this.directoryIndex.get(pluginId);
		if (!indexed) return undefined;

		return (await directoryExists(join(this.pluginsDirectory, indexed))) ? indexed : undefined;
	}

	/** Resolves a plugin id to its directory name via the lockfile record, then the id→directory index. */
	async findDirectoryNameForPluginId(pluginId: string): Promise<string | undefined> {
		// The lockfile records where the installer actually put the plugin; a
		// manifest scan can also see stale duplicate directories with the same id.
		const lockfile = await this.lockfileStore.read();
		const resolved = await resolvePluginDirectoryName(pluginId, lockfile, this.pluginsDirectory);
		if (resolved) {
			this.directoryIndex.set(pluginId, resolved);

			return resolved;
		}

		return await this.directoryIndex.resolve(pluginId, this.pluginsDirectory);
	}

	async loadAll(): Promise<void> {
		// Boot / reload-all: the SDK shim, stale runtime mirrors and expired blobs are independent.
		// awaits: sequential — the directory index scans the plugins root, which the SDK shim writes into
		await Promise.all([
			ensurePluginSdkShim(this.pluginsDirectory),
			clearPluginRuntimes(this.runtimeRoot),
			pluginBlobsService.purgeExpired(),
		]);
		// The index scans the plugins root and reads the manifests; it hands back
		// the directory names and the manifests it read, so neither the root scan
		// nor the manifest reads happen a second time.
		const { directories: pluginNames, manifests: indexedManifests } = await this.directoryIndex.refresh(this.pluginsDirectory);
		if (pluginNames.length === 0) {
			this.logger.info("No plugins found");

			return;
		}

		// Disabled plugins persist that state in the lockfile (keyed by id); resolve ids
		// to directory names through the index (identity is the installer fallback).
		// Read through this loader's cached lockfile store, not a fresh installer.
		const lockfile = await this.lockfileStore.read();
		const disabledDirectoryNames = new Set<string>();
		for (const [id, record] of Object.entries(lockfile.plugins)) {
			if (record.disabled === true) disabledDirectoryNames.add(this.directoryIndex.get(id) ?? id);
		}

		const loadableNames = pluginNames.filter((name) => !disabledDirectoryNames.has(name));
		const skippedCount = pluginNames.length - loadableNames.length;
		if (skippedCount > 0) {
			this.logger.info(`Skipped ${skippedCount} disabled plugin(s)`);
		}

		if (loadableNames.length === 0) {
			this.logger.info("No loadable plugins found");

			return;
		}

		this.logger.info(`Found ${loadableNames.length} plugins to load`);

		// Manifests are read once, before any module is imported, so the dependency
		// graph reflects the whole loadable set. An unreadable manifest is left for
		// `load()` to report in the first batch, exactly as before.
		const manifests = await this.batches.readManifests(loadableNames, indexedManifests);
		const plan = planPluginLoads(loadableNames.map((name) => ({ name, manifest: manifests.get(name) })));
		const failedIds = this.batches.recordBlocked(plan.blocked);

		let successful = 0;
		let failed = failedIds.size;
		// Each dependency batch finishes before its dependents start; inside a batch loads stay concurrent.
		for (const batch of plan.batches) {
			const filtered = this.batches.filterBatch(batch, manifests, failedIds);
			failed += filtered.failed;
			const outcome = await this.batches.loadBatch(filtered.loadable, manifests);
			successful += outcome.successful;
			failed += outcome.failed;
			for (const id of outcome.failedIds) failedIds.add(id);
		}

		this.logger.info(`Loaded: ${successful}/${loadableNames.length} plugins (errors: ${failed})`);
	}

	/** Directory for a plugin given by directory name or manifest id; a manifest id resolves through the index instead of a rescan. */
	private async resolvePluginDirectory(pluginNameOrId: string): Promise<{ pluginDir: string; pluginName: string }> {
		let pluginDir = join(this.pluginsDirectory, pluginNameOrId);
		let pluginName = pluginNameOrId;

		if (!(await directoryExists(pluginDir))) {
			// Not a directory name — resolve by manifest id through the index instead of rescanning.
			const resolvedName = await this.findDirectoryNameForPluginId(pluginNameOrId);
			if (resolvedName) {
				pluginName = resolvedName;
				pluginDir = join(this.pluginsDirectory, resolvedName);
			}
		}

		return { pluginDir, pluginName };
	}

	/** Loads the optional ui.json into the scope; a malformed manifest skips UI contributions, not the plugin. */
	private async loadUiManifest(pluginDir: string, scope: PluginScope, declaredPath = "./ui.json"): Promise<void> {
		const uiManifestPath = resolveWithin(pluginDir, declaredPath);
		if (!uiManifestPath) {
			this.logger.warn("Skipping plugin ui.json outside its package", { pluginDir, declaredPath });

			return;
		}
		const uiManifestRaw = await readJsonFile<unknown>(uiManifestPath, { silent: true, maxSize: MAX_UI_MANIFEST_BYTES });
		if (uiManifestRaw === null) return;

		try {
			validatePluginUiManifest(uiManifestRaw);
			// Inline schemaRef files so the client receives renderable schemas.
			scope.setUiManifest(await resolvePluginUiSchemas(pluginDir, uiManifestRaw));
		} catch (error) {
			// ui.json is optional — a malformed manifest skips UI contributions, not the plugin.
			this.logger.warn("Skipping invalid plugin ui.json", { pluginDir, error: errorMessage(error) });
		}
	}

	/** Imports the plugin entry from its runtime copy and checks that its default export is a ReelVault plugin. */
	private async importPlugin(manifest: LoadedPluginManifest, runtimeDirectory: string): Promise<ReelVaultPlugin> {
		this.registry.markPhase(manifest.id, "entry");
		const entryPath = resolvePluginEntry(runtimeDirectory, manifest);
		this.registry.advance(manifest.id, "resolved", "entry");
		this.registry.markPhase(manifest.id, "import");
		const module: unknown = await import(pathToFileURL(entryPath).href);
		const defaultExport = isRecord(module) ? module.default : undefined;
		if (!defaultExport) {
			throw new DomainError("validation", `Plugin ${manifest.id} is missing a default export`, {
				code: "plugin.export_missing",
				params: { plugin: manifest.id },
			});
		}

		if (!isReelVaultPlugin(defaultExport))
			throw new DomainError("validation", `Plugin ${manifest.id} has an invalid default export`, {
				code: "plugin.export_invalid",
				params: { plugin: manifest.id },
			});

		return defaultExport;
	}

	/** Registers a loaded plugin and binds its scope; returns the runtime that describes it. */
	private registerLoadedPlugin(
		manifest: Awaited<ReturnType<typeof loadPluginManifest>>,
		plugin: ReelVaultPlugin,
		configDefinition: ConfigDefinition | undefined,
		scope: PluginScope,
	): ReturnType<typeof buildPluginRuntime> {
		const runtime = buildPluginRuntime(manifest, plugin, configDefinition, scope);
		this.registry.register(runtime, scope.getProviders(), scope.getAnalyzers(), scope.getSubtitleProviders());
		this.pluginScopes.set(manifest.id, scope);

		const uiManifest = scope.getUiManifest();
		if (uiManifest) {
			this.registry.setUiManifest(manifest.id, uiManifest);
		}

		return runtime;
	}

	async load(pluginNameOrId: string, preloadedManifest?: PluginManifest): Promise<void> {
		// Keep the SDK shim current on every load — catalog-installed plugins ship without node_modules.
		await ensurePluginSdkShim(this.pluginsDirectory);

		// Never join an unvalidated identifier: a `..%2F` path param must not escape the plugins directory.
		if (!PLUGIN_ID_PATTERN.test(pluginNameOrId)) {
			throw new DomainError("validation", "Invalid plugin identifier", { code: "plugin.invalid_identifier" });
		}

		const { pluginDir, pluginName } = await this.resolvePluginDirectory(pluginNameOrId);

		// Defense in depth — the resolved directory must stay inside the plugins root.
		if (!isSubpath(pluginDir, this.pluginsDirectory)) {
			throw new DomainError("validation", "Invalid plugin directory", { code: "plugin.invalid_identifier" });
		}

		// A plugin that is not installed is not a broken package — refuse it before it can be recorded as failed.
		await assertInstalledPluginDirectory(pluginDir, pluginNameOrId);

		// A package whose manifest could not be read is listed under its directory name; a retry starts clean.
		this.registry.clearFailure(pluginName);

		const scope = new PluginScope();
		let trackedPluginId: string | undefined;
		let manifest: Awaited<ReturnType<typeof loadPluginManifest>> | undefined;
		let plugin: ReelVaultPlugin | undefined;
		let configDefinition: ConfigDefinition | undefined;

		try {
			manifest = preloadedManifest ?? (await loadPluginManifest(pluginDir));
			// Package validation also checks this floor, but a plugin installed by an
			// older server (or dropped in by hand) must never be loaded on boot.
			const versionError = minServerVersionError(manifest.minServerVersion, `Plugin ${manifest.id}`, "plugin.server_too_old");
			if (versionError) throw versionError;
			// Installer-managed packages are verified against their lockfile record before any
			// of their code is imported; a mismatch is a failed load, never a rewritten record.
			await assertRecordedIntegrity({
				lockfileStore: this.lockfileStore,
				pluginId: manifest.id,
				pluginDir,
				integrityState: this.integrityState,
			});
			const loadedManifest = manifest;
			this.directoryIndex.set(loadedManifest.id, pluginName);

			// Consent is checked before any module is imported or the registry is
			// begun; a refusal is recorded as a failed plugin with its own code.
			const grant = await this.resolveGrant(loadedManifest);
			scope.setGrant(grant.capabilities, grant.legacy);

			// A live runtime means this plugin is already loaded. A failed record is
			// status-only (get() hides it) and begin() replaces it with this retry.
			if (this.registry.get(manifest.id)) {
				this.logger.warn(`Plugin ${manifest.id} already loaded, skipping`);

				return;
			}

			this.registry.begin(manifest);
			trackedPluginId = manifest.id;
			// Import from a unique hard-linked mirror so an in-place upgrade can never
			// be served from Bun's path-keyed ESM cache.
			const runtimeDirectory = await materializePluginRuntime(pluginDir, this.runtimeRoot);
			scope.setRuntimeDirectory(runtimeDirectory);
			this.registry.markPhase(manifest.id, "config");
			const rawConfig = await this.config.load(pluginDir);
			this.registry.advance(manifest.id, "validated", "config");

			// awaits: sequential — the UI manifest is attached to the scope before the plugin is imported
			await this.loadUiManifest(pluginDir, scope, loadedManifest.contributes?.ui ?? "./ui.json");

			const loadedPlugin = await this.runPluginStep("import", serverConfig.plugins.lifecycle.loadTimeoutMs, () =>
				this.importPlugin(loadedManifest, runtimeDirectory),
			);
			plugin = loadedPlugin;

			// Parse the stored values through the plugin's own config schema before setup() sees them.
			configDefinition = isRecord(loadedPlugin) && isConfigDefinition(loadedPlugin.config) ? loadedPlugin.config : undefined;
			await this.activateLoadedPlugin({ manifest: loadedManifest, plugin: loadedPlugin, rawConfig, configDefinition, scope });
		} catch (error) {
			await this.handleLoadFailure({ scope, plugin, trackedPluginId, manifest, pluginName, configDefinition, error });
			throw error;
		}
	}

	/**
	 * Resolves the capabilities a plugin may use. v1 predates consent and is
	 * auto-granted on every load; v2 needs an unrevoked grant whose hash matches
	 * the manifest. A mismatched grant is revoked before the plugin is refused,
	 * so an approval for an older manifest can never be reused.
	 */
	private async resolveGrant(manifest: LoadedPluginManifest): Promise<{
		capabilities: readonly PluginCapabilityName[];
		legacy: boolean;
	}> {
		const consent = consentFromManifest(manifest);
		if (manifest.apiVersion !== 2) {
			await pluginGrantsService.grantLegacy(consent);

			return { capabilities: consent.capabilities, legacy: true };
		}

		const grant = await pluginGrantsService.findByPluginId(manifest.id);
		if (grant?.revokedAt === null && grant.permissionsHash === pluginPermissionsHash(consent)) {
			return { capabilities: grant.capabilities, legacy: false };
		}

		if (grant?.revokedAt === null) await pluginGrantsService.revoke(manifest.id);
		throw new DomainError("validation", `Plugin ${manifest.id} needs administrator consent before it can load`, {
			code: "plugin.consent_required",
			params: { plugin: manifest.id },
		});
	}

	/** Runs the plugin's setup, provider initialization and activation under the load deadline. */
	private async activateLoadedPlugin(params: {
		manifest: Awaited<ReturnType<typeof loadPluginManifest>>;
		plugin: ReelVaultPlugin;
		rawConfig: Record<string, unknown>;
		configDefinition: ConfigDefinition | undefined;
		scope: PluginScope;
	}): Promise<void> {
		const { manifest, plugin, rawConfig, configDefinition, scope } = params;
		// Lenient at load: a stored config that is empty, partial, or predates tightened bounds must not keep the
		// plugin from starting on defaults; the strict parse stays on the save path (manager/config.service.ts).
		const config = validatePluginConfig(rawConfig, configDefinition, { lenient: true });
		// Saving the configuration reloads the plugin, so the gate is applied once, here.
		const uiManifest = scope.getUiManifest();
		if (uiManifest) scope.setUiManifest(filterDecorationsBySettings(uiManifest, config));

		this.registry.markPhase(manifest.id, "setup");
		const pluginLogger = createLogger(`Plugin:${manifest.id}`);
		scope.setDeclaredCapabilities(manifest.capabilities);
		// A v2 manifest's hosts and quotas are consent-bound; v1 manifests have neither.
		scope.setHttpHosts(manifest.apiVersion === 2 ? (manifest.hosts ?? []) : undefined);
		scope.setQuotas(manifest.apiVersion === 2 ? manifest.quotas : undefined);
		// Bind the id before setup(): host capabilities usable during setup
		// (notification channels) need the namespace, not just lifecycle hooks.
		scope.bindPluginId(manifest.id);

		await this.runPluginStep("setup", serverConfig.plugins.lifecycle.loadTimeoutMs, () =>
			plugin.setup(
				createPluginHost(manifest.id, pluginLogger, config, scope, {
					apiVersion: manifest.apiVersion,
					capabilities: manifest.capabilities,
				}),
			),
		);
		this.registry.advance(manifest.id, "initialized", "initialization");

		// awaits: sequential — providers are initialized before jobs are registered
		await this.runPluginStep("provider initialization", serverConfig.plugins.lifecycle.loadTimeoutMs, () =>
			scope.initializeProviders(config),
		);
		await scope.registerJobs(manifest.id);
		scope.registerHttpRoutes(manifest.id);
		this.registry.markPhase(manifest.id, "activation");

		// A manifest that declares its contributions promises exactly the set it registers.
		const registered = scope.runtimeContributions();
		assertRuntimeContributions(manifest, {
			...registered,
			providers: [
				...registered.providers,
				...pluginAuthProviderBus
					.list()
					.filter((provider) => provider.pluginId === manifest.id)
					.map((provider) => ({ id: provider.id, kind: "auth" })),
			],
			services: pluginServicesBus
				.list()
				.filter((service) => service.pluginId === manifest.id)
				.map((service) => ({ id: service.id, version: service.version })),
		});

		const runtime = this.registerLoadedPlugin(manifest, plugin, configDefinition, scope);

		if (plugin.onEnable) {
			await this.runPluginStep("onEnable", serverConfig.plugins.lifecycle.loadTimeoutMs, () => plugin.onEnable?.());
		}

		this.registry.enable(manifest.id);
		pluginEventBus.publish("plugin.enabled", { pluginId: manifest.id });
		realtimeService.broadcast("plugin:enabled", { pluginId: manifest.id });
		this.logger.info(`Plugin [${manifest.id}@${manifest.version}] loaded successfully`, {
			hasConfig: hasEntry(config),
			providers: runtime.providerIds.length,
			subtitleProviders: runtime.subtitleProviderIds.length,
			jobs: runtime.jobNames.length,
		});
	}

	/** Cleanup and registry bookkeeping for a failed load; never replaces the original error. */
	private async handleLoadFailure(params: {
		scope: PluginScope;
		plugin: ReelVaultPlugin | undefined;
		trackedPluginId: string | undefined;
		manifest: Awaited<ReturnType<typeof loadPluginManifest>> | undefined;
		pluginName: string;
		configDefinition: ConfigDefinition | undefined;
		error: unknown;
	}): Promise<void> {
		const { scope, plugin, trackedPluginId, manifest, pluginName, configDefinition, error } = params;

		// A cleanup failure must not replace the load failure or skip its registry record.
		try {
			await this.runPluginStep("failed-load cleanup", serverConfig.plugins.lifecycle.unloadTimeoutMs, () => scope.cleanup());
		} catch (cleanupError) {
			this.logger.warn("Plugin scope cleanup failed during load error handling", {
				pluginId: trackedPluginId,
				error: errorMessage(cleanupError),
			});
		}

		await this.runFailedLoadUnload(plugin, trackedPluginId);
		const phase = this.recordLoadFailure({ trackedPluginId, manifest, pluginName, configDefinition }, error);
		this.logger.error(`Failed to load plugin ${pluginName}`, error, { failurePhase: phase });
	}

	/** A partially-initialized plugin may have opened timers/sockets during setup(), so its unload hook still runs. */
	private async runFailedLoadUnload(plugin: ReelVaultPlugin | undefined, trackedPluginId: string | undefined): Promise<void> {
		if (!plugin?.onUnload) return;

		try {
			await this.runPluginStep("failed-load onUnload", serverConfig.plugins.lifecycle.unloadTimeoutMs, () => plugin.onUnload?.());
		} catch (unloadError) {
			this.logger.warn("Plugin onUnload failed during load error cleanup", {
				pluginId: trackedPluginId,
				error: errorMessage(unloadError),
			});
		}
	}

	/** Records a failed load in the registry; returns the phase a tracked plugin failed in. */
	private recordLoadFailure(
		attempt: {
			trackedPluginId: string | undefined;
			manifest: LoadedPluginManifest | undefined;
			pluginName: string;
			configDefinition: ConfigDefinition | undefined;
		},
		err: unknown,
	): PluginLoadPhase | undefined {
		const { trackedPluginId, manifest, pluginName, configDefinition } = attempt;
		if (trackedPluginId) {
			// fail() records the failure on the plugin's own record and detaches its
			// contributions; only the scope and index are released here.
			const phase = this.registry.fail(trackedPluginId, err, configDefinition);
			this.releasePluginScope(trackedPluginId);

			return phase;
		}

		if (manifest) {
			this.registry.recordFailure(manifest, err, undefined, configDefinition);
		} else {
			// plugin.json missing or invalid: without this the admin saw nothing at all for a broken package.
			this.registry.recordFailure({ id: pluginName, name: pluginName, version: "unknown" }, err, "manifest");
		}

		return undefined;
	}

	/** Drops a plugin from the registry, the directory index and its scope. */
	private forget(pluginId: string): void {
		this.releasePluginScope(pluginId);
		this.registry.unregister(pluginId);
	}

	/** Releases the scope, directory index and buses without touching the registry record (a failed load keeps its record). */
	private releasePluginScope(pluginId: string): void {
		// A retained host object must not keep authenticating users after unload.
		pluginAuthProviderBus.offPlugin(pluginId);
		pluginServicesBus.offPlugin(pluginId);
		this.directoryIndex.delete(pluginId);
		this.pluginScopes.delete(pluginId);
	}

	/**
	 * Plugin code is arbitrary and in-process: one `setup`, provider init or
	 * lifecycle hook that never settles must not hold the global lifecycle lock
	 * (and every later admin request) forever.
	 */
	private async runPluginStep<T>(label: string, timeoutMs: number, step: () => T | Promise<T>): Promise<T> {
		return await withTimeout(Promise.resolve().then(step), timeoutMs, `Plugin step ${label}`);
	}

	async reloadPlugin(pluginId: string): Promise<void> {
		const pluginName = (await this.findDirectoryNameForPluginId(pluginId)) ?? pluginId;

		// awaits: sequential — the plugin unloads before it is loaded again
		await this.unloadPlugin(pluginId);
		await this.load(pluginName);
	}

	async unloadPlugin(pluginId: string): Promise<void> {
		const runtime = this.registry.get(pluginId);
		if (!runtime) {
			// A failed record stays listed until an explicit uninstall or retry
			// replaces it; only its scope is released here.
			if (this.registry.hasFailure(pluginId)) {
				try {
					await this.runPluginStep("failed cleanup", serverConfig.plugins.lifecycle.unloadTimeoutMs, () =>
						this.pluginScopes.get(pluginId)?.cleanup(),
					);
				} catch {
					// A failed plugin's cleanup errors were already recorded in the registry.
				}
				this.releasePluginScope(pluginId);

				return;
			}

			this.forget(pluginId);

			return;
		}

		const plugin = runtime.plugin;
		if (!plugin) {
			try {
				await this.runPluginStep("failed cleanup", serverConfig.plugins.lifecycle.unloadTimeoutMs, () =>
					this.pluginScopes.get(pluginId)?.cleanup(),
				);
			} catch {
				// A failed plugin's cleanup errors were already recorded in the registry.
			}

			this.forget(pluginId);

			return;
		}

		this.registry.disable(pluginId);
		pluginAccessBus.offPlugin(pluginId);
		pluginPlaybackBus.offPlugin(pluginId);
		pluginWriteBus.offPlugin(pluginId);
		// Services disappear immediately at disable time; consumers are not reloaded.
		pluginServicesBus.offPlugin(pluginId);
		pluginEventBus.publish("plugin.disabled", { pluginId });
		realtimeService.broadcast("plugin:disabled", { pluginId });
		let lifecycleError: Error | undefined;

		try {
			await this.runPluginStep("onDisable", serverConfig.plugins.lifecycle.unloadTimeoutMs, () => plugin.onDisable?.());
		} catch (error) {
			lifecycleError = toLifecycleError(error);
		}

		try {
			await this.runPluginStep("scope cleanup", serverConfig.plugins.lifecycle.unloadTimeoutMs, () =>
				this.pluginScopes.get(pluginId)?.cleanup(),
			);
		} catch (error) {
			lifecycleError ??= toLifecycleError(error);
		}

		try {
			await this.runPluginStep("onUnload", serverConfig.plugins.lifecycle.unloadTimeoutMs, () => plugin.onUnload?.());
		} catch (error) {
			lifecycleError ??= toLifecycleError(error);
		} finally {
			this.forget(pluginId);
		}

		this.logger.info(`Plugin ${pluginId} unloaded`);
		if (lifecycleError) throw lifecycleError;
	}

	/**
	 * Unloads every registered plugin on process shutdown so `onDisable`,
	 * `onUnload` and provider `dispose()` get to run. Each unload is time-boxed
	 * and its failure only logged — a misbehaving plugin must not be able to
	 * stall or abort the server exit.
	 */
	async unloadAll(): Promise<void> {
		const pluginIds = this.registry.getAll().map((runtime) => runtime.manifest.id);
		if (pluginIds.length === 0) return;

		await mapConcurrent(pluginIds, serverConfig.plugins.lifecycle.disposeConcurrency, async (pluginId) => {
			try {
				await withTimeout(this.unloadPlugin(pluginId), serverConfig.plugins.lifecycle.unloadTimeoutMs, `Unload of ${pluginId}`);
			} catch (error) {
				this.logger.error("Plugin failed to unload cleanly during shutdown", error, { pluginId });
			}
		});
	}

	/**
	 * Unloads a plugin and drains its workers ahead of an uninstall. Split from
	 * `removePluginData` so the package directory can be removed first: if that
	 * fails, the plugin is still installed and its data must survive.
	 */
	async prepareUninstall(pluginId: string): Promise<void> {
		// Capture job ids before unloading so in-flight handlers are drained while
		// the plugin is still loaded. Namespaced worker ids only — raw job names
		// could match core workers.
		const jobNames = this.pluginScopes.get(pluginId)?.getRegisteredJobIds() ?? [];
		try {
			await workerService.drainWorkers(jobNames, serverConfig.plugins.lifecycle.unloadTimeoutMs);
		} catch (error) {
			// Bounded drain: proceed with removal even if a handler ignored its abort.
			this.logger.warn("Plugin job drain failed before data removal", { pluginId, error: errorMessage(error) });
		}
		await this.unloadPlugin(pluginId);

		this.directoryIndex.delete(pluginId);
	}

	/** Removes the plugin's stored data; called after its package directory is gone. */
	async removePluginData(pluginId: string): Promise<void> {
		await Promise.all([
			pluginStorageService.removeForPlugin(pluginId),
			pluginBlobsService.removeForPlugin(pluginId),
			pluginArtifactsService.removeForPlugin(pluginId),
			pluginGrantsService.remove(pluginId),
		]);
		this.logger.info(`Plugin ${pluginId} data removed`);
	}
}
