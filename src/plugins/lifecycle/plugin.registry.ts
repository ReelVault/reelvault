import type { Logger, PluginMediaFile } from "@reelvault/sdk/common";
import type {
	ConfigDefinition,
	MediaAnalysis,
	MediaAnalyzer,
	MetadataProvider,
	PluginLoadPhase,
	PluginManifest,
	PluginRuntime,
	PluginRuntimeMode,
	PluginStatus,
	PluginUiManifest,
	ProviderStatus,
	SubtitleProvider,
	SubtitleProviderStatus,
} from "@reelvault/sdk/plugin";

import { DomainError, errorMessage } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";

import { applyUiOverrides, PLUGIN_UI_MASTER_KEY } from "./plugin-ui-contributions.utils";
import { createPluginStatus, pluginErrorCode } from "./plugin.status";
import { MediaAnalysisFanout } from "./registry/media-analysis.fanout";
import { PluginEntityTable } from "./registry/plugin-entity.registry";
import { collectUiManifestTags, filterRunningSeasonalEvents, filterUiManifestForRole } from "./registry/ui-manifest.utils";

const PRE_ACTIVATION_STATES = new Set<PluginRuntime["state"]>(["discovered", "validated", "resolved", "initialized"]);

const ADVANCE_TRANSITIONS: Record<PluginRuntime["state"], "validated" | "resolved" | "initialized" | undefined> = {
	discovered: "validated",
	validated: "resolved",
	resolved: "initialized",
	initialized: "initialized",
	enabled: undefined,
	disabled: undefined,
	failed: undefined,
	unloaded: undefined,
};

function alreadyRegistered(pluginId: string): DomainError {
	return new DomainError("validation", `Plugin "${pluginId}" is already registered`, {
		code: "plugin.already_registered",
		params: { plugin: pluginId },
	});
}

/**
 * How a plugin's code is hosted. A runtime fact recorded by the loader, not a
 * preference: `worker` means the plugin's module graph lives in a killable
 * Worker. The SDK status carries it from the rollout on.
 */
export type { PluginRuntimeMode };

export class PluginRegistry {
	readonly logger: Logger = createLogger("PluginRegistry");
	private readonly plugins = new Map<string, PluginRuntime>();
	private readonly subtitleProviders = new PluginEntityTable<SubtitleProvider>("Subtitle provider");
	private readonly providers = new PluginEntityTable<MetadataProvider>("Provider", { sortById: true });
	private readonly mediaAnalysis = new MediaAnalysisFanout();
	private readonly uiManifests = new Map<string, PluginUiManifest>();
	/** Hosting mode of each plugin's last runtime, set by the loader; dropped with the record. */
	private readonly runtimeModes = new Map<string, PluginRuntimeMode>();
	/** Workers the loader terminated since boot; a runtime fact the metrics scrape reports. */
	private workerTerminations = 0;
	/** Admin choice per plugin id: its declared CSP sources are not applied. Survives reloads; uninstall clears it. */
	private readonly cspDisabledPlugins = new Set<string>();
	/**
	 * Bumped whenever the live plugin set changes — `begin`, `register`, `fail`, a
	 * `recordFailure` of a live record, and `unregister` of a live plugin — so
	 * provider-scoped caches keyed by ids are invalidated on reload.
	 */
	private generation = 0;
	/** Merged plugin CSP sources, keyed by the generation they were computed for. */
	private cspCache: { generation: number; directives: Record<string, string[]> } | null = null;
	/**
	 * Reloads per plugin id since boot: successful load cycles after the first one. Bun's ESM
	 * cache never releases an imported module graph, so every reload keeps one more of them
	 * until the process restarts. Kept across unload, disable and failed retries on purpose.
	 */
	private readonly reloads = new Map<string, number>();
	/** Running sum of {@link reloads}; kept incrementally so a load does not re-sum every plugin's count. */
	private reloadTotal = 0;

	begin(manifest: PluginManifest): void {
		// A failed record is status-only: a retry replaces it instead of colliding with it.
		const existing = this.plugins.get(manifest.id);
		if (existing && existing.state !== "failed") throw alreadyRegistered(manifest.id);

		// A new attempt starts without a hosting mode; the loader records it when the import begins.
		this.runtimeModes.delete(manifest.id);
		this.plugins.set(manifest.id, {
			manifest,
			state: "discovered",
			providerIds: [],
			subtitleProviderIds: [],
			analyzerIds: [],
			jobNames: [],
			failurePhase: "manifest",
		});
		// A discovered plugin already changes the CSP set; without this the policy cached before
		// discovery is served until activation bumps the generation.
		this.generation += 1;
	}

	advance(pluginId: string, state: "validated" | "resolved" | "initialized", phase: PluginLoadPhase): void {
		const runtime = this.requirePlugin(pluginId);
		if (ADVANCE_TRANSITIONS[runtime.state] !== state) {
			throw new DomainError("validation", `Plugin ${pluginId} cannot transition from ${runtime.state} to ${state}`, {
				code: "plugin.state_invalid",
				params: { plugin: pluginId },
			});
		}

		runtime.state = state;
		runtime.failurePhase = phase;
	}

	markPhase(pluginId: string, phase: PluginLoadPhase): void {
		this.requirePlugin(pluginId).failurePhase = phase;
	}

	register(
		runtime: PluginRuntime,
		providers: readonly MetadataProvider[],
		analyzers: readonly MediaAnalyzer[] = [],
		subtitleProviders: readonly SubtitleProvider[] = [],
	): void {
		const pluginId = runtime.manifest.id;
		const existing = this.plugins.get(pluginId);
		if (existing && existing.state !== "failed" && (existing.plugin || !PRE_ACTIVATION_STATES.has(existing.state))) {
			throw alreadyRegistered(pluginId);
		}

		this.providers.assertRegisterable(providers);
		this.mediaAnalysis.assertRegisterable(analyzers);
		this.subtitleProviders.assertRegisterable(subtitleProviders);

		runtime.state = "initialized";
		runtime.error = undefined;
		runtime.errorCode = undefined;
		runtime.failurePhase = "activation";
		this.plugins.set(pluginId, runtime);
		this.generation += 1;
		this.providers.register(pluginId, providers);
		this.mediaAnalysis.register(pluginId, analyzers);
		this.subtitleProviders.register(pluginId, subtitleProviders);
		this.recordLoadCycle(pluginId);
	}

	enable(pluginId: string): void {
		this.transition(pluginId, "enabled");
	}

	disable(pluginId: string): void {
		this.transition(pluginId, "disabled");
	}

	/**
	 * Marks a tracked plugin failed, in place: the same record keeps the
	 * manifest identity and config definition, and its contributions are
	 * detached so a failed plugin serves nothing. Returns the failing phase.
	 */
	fail(pluginId: string, error: unknown, configDefinition?: ConfigDefinition): PluginLoadPhase | undefined {
		const runtime = this.requirePlugin(pluginId);
		runtime.state = "failed";
		runtime.error = errorMessage(error);
		runtime.failurePhase ??= "activation";
		runtime.errorCode = pluginErrorCode(error, runtime.failurePhase);
		if (configDefinition) runtime.configDefinition = configDefinition;
		this.detachContributions(pluginId);
		this.generation += 1;

		return runtime.failurePhase;
	}

	/**
	 * Records a failure for a plugin that never began loading (blocked,
	 * dependency-refused, or refused before `begin`). One record per plugin:
	 * creates the status-only record, or updates the failure in place.
	 */
	recordFailure(
		manifest: Pick<PluginManifest, "id" | "name" | "version" | "description">,
		error: unknown,
		failurePhase?: PluginLoadPhase,
		configDefinition?: ConfigDefinition,
	): void {
		const existing = this.plugins.get(manifest.id);
		if (existing) {
			const wasLive = existing.state !== "failed";
			existing.state = "failed";
			existing.error = errorMessage(error);
			existing.errorCode = pluginErrorCode(error, failurePhase);
			existing.failurePhase = failurePhase;
			if (configDefinition) existing.configDefinition = configDefinition;
			if (wasLive) {
				this.detachContributions(manifest.id);
				this.generation += 1;
			}

			return;
		}

		this.plugins.set(manifest.id, {
			manifest: {
				id: manifest.id,
				name: manifest.name,
				version: manifest.version,
				description: manifest.description,
				entry: "",
				capabilities: [],
			},
			state: "failed",
			providerIds: [],
			subtitleProviderIds: [],
			analyzerIds: [],
			jobNames: [],
			error: errorMessage(error),
			errorCode: pluginErrorCode(error, failurePhase),
			failurePhase,
			...(configDefinition ? { configDefinition } : {}),
		});
	}

	/** Forgets a recorded load failure, e.g. before the plugin is retried or after it was fixed. */
	clearFailure(pluginId: string): void {
		if (this.plugins.get(pluginId)?.state === "failed") this.plugins.delete(pluginId);
	}

	/** Whether a status-only failed record exists for this plugin. */
	hasFailure(pluginId: string): boolean {
		return this.plugins.get(pluginId)?.state === "failed";
	}

	unregister(pluginId: string): boolean {
		const runtime = this.plugins.get(pluginId);
		if (!runtime) return false;

		const wasLive = runtime.state !== "failed";
		runtime.state = "unloaded";
		if (wasLive) this.generation += 1;
		this.plugins.delete(pluginId);
		this.runtimeModes.delete(pluginId);
		this.detachContributions(pluginId);
		this.logger.info("Plugin unregistered", { pluginId });

		return true;
	}

	/**
	 * The live runtime of a plugin. A failed record is status-only — identity,
	 * error and config definition for the admin view — so it is not a runtime
	 * a caller can act through; {@link hasFailure} distinguishes the two.
	 */
	get(pluginId: string): PluginRuntime | undefined {
		const runtime = this.plugins.get(pluginId);

		return runtime?.state === "failed" ? undefined : runtime;
	}

	private detachContributions(pluginId: string): void {
		this.uiManifests.delete(pluginId);
		this.providers.removeForPlugin(pluginId);
		this.mediaAnalysis.removeForPlugin(pluginId);
		this.subtitleProviders.removeForPlugin(pluginId);
	}

	/**
	 * Config definition of a loaded or failed plugin. A failed load must stay
	 * configurable — the admin fixes the values, then reloads the plugin.
	 */
	getConfigDefinition(pluginId: string): ConfigDefinition | undefined {
		return this.plugins.get(pluginId)?.configDefinition;
	}

	/** Monotonic counter of live plugin-set changes (see `generation`) — used to epoch provider caches. */
	getGeneration(): number {
		return this.generation;
	}

	/** Reloads of one plugin since boot: successful load cycles after the first one. */
	getReloadCount(pluginId: string): number {
		return this.reloads.get(pluginId) ?? 0;
	}

	/**
	 * Reloads of every plugin since boot: a lower bound on the module graphs the ESM cache keeps,
	 * since a failed import or setup retains one without being counted.
	 */
	getReloadTotal(): number {
		return this.reloadTotal;
	}

	/** Records how the plugin's code is hosted (the loader decides; this is the admin-visible fact). */
	setRuntimeMode(pluginId: string, mode: PluginRuntimeMode): void {
		this.runtimeModes.set(pluginId, mode);
	}

	/** Hosting mode of the plugin's last runtime; undefined once its record is gone. */
	getRuntimeMode(pluginId: string): PluginRuntimeMode | undefined {
		return this.runtimeModes.get(pluginId);
	}

	/** Live plugins per hosting mode, for the metrics scrape; a failed record is not hosted anymore. */
	getRuntimeModeCounts(): Record<PluginRuntimeMode, number> {
		const counts: Record<PluginRuntimeMode, number> = { "in-process": 0, worker: 0 };
		for (const [pluginId, mode] of this.runtimeModes) {
			const runtime = this.plugins.get(pluginId);
			if (!runtime || runtime.state === "failed") continue;
			counts[mode] += 1;
		}

		return counts;
	}

	/** One terminated plugin Worker; the loader that killed it reports it here. */
	recordWorkerTermination(): void {
		this.workerTerminations += 1;
	}

	/** Plugin Workers terminated since boot (or since the last {@link clear}). */
	getWorkerTerminations(): number {
		return this.workerTerminations;
	}

	/**
	 * CSP sources declared by loaded plugins, merged per directive and sorted for
	 * stable headers. Cached per generation — a manifest never changes while its
	 * plugin stays registered.
	 */
	getCspDirectives(): Record<string, string[]> {
		if (this.cspCache?.generation === this.generation) return this.cspCache.directives;

		const merged = new Map<string, Set<string>>();
		for (const runtime of this.plugins.values()) {
			if (runtime.state === "failed") continue;
			if (this.cspDisabledPlugins.has(runtime.manifest.id)) continue;

			const csp = runtime.manifest.csp;
			if (!csp) continue;

			for (const [directive, sources] of Object.entries(csp)) {
				const values = merged.get(directive) ?? new Set<string>();
				for (const source of sources) values.add(source);
				merged.set(directive, values);
			}
		}

		const directives = Object.fromEntries([...merged].map(([directive, sources]) => [directive, [...sources].toSorted()]));
		this.cspCache = { generation: this.generation, directives };

		return directives;
	}

	/** Refuses or allows the CSP sources a plugin declares. Takes effect on the next response. */
	setCspDisabled(pluginId: string, disabled: boolean): void {
		if (disabled) this.cspDisabledPlugins.add(pluginId);
		else this.cspDisabledPlugins.delete(pluginId);
		this.cspCache = null;
	}

	/** Live runtimes only — a failed record is status-only and listed by {@link getFailedStatuses}. */
	getAll(): PluginRuntime[] {
		return [...this.plugins.values()].filter((runtime) => runtime.state !== "failed");
	}

	getStatuses(): PluginStatus[] {
		return this.getAll().map((runtime) =>
			createPluginStatus({
				id: runtime.manifest.id,
				name: runtime.manifest.name,
				version: runtime.manifest.version,
				state: runtime.state,
				providers: runtime.providerIds.length,
				subtitleProviders: runtime.subtitleProviderIds.length,
				jobs: runtime.jobNames.length,
				description: runtime.manifest.description,
				runtimeMode: this.runtimeModes.get(runtime.manifest.id),
				errorCode: runtime.errorCode,
				failurePhase: runtime.failurePhase,
			}),
		);
	}

	getFailedStatuses(): PluginStatus[] {
		return [...this.plugins.values()]
			.filter((runtime) => runtime.state === "failed")
			.map((runtime) =>
				createPluginStatus({
					id: runtime.manifest.id,
					name: runtime.manifest.name,
					version: runtime.manifest.version,
					state: "failed",
					errorCode: runtime.errorCode,
					description: runtime.manifest.description,
					runtimeMode: this.runtimeModes.get(runtime.manifest.id),
					failurePhase: runtime.failurePhase,
				}),
			);
	}

	getProvider(providerId: string): MetadataProvider | undefined {
		return this.providers.get(providerId);
	}

	getProviders(): MetadataProvider[] {
		return this.providers.getAll();
	}

	getProviderStatus(): ProviderStatus[] {
		return this.providers.getStatuses();
	}

	getSubtitleProvider(providerId: string): SubtitleProvider | undefined {
		return this.subtitleProviders.get(providerId);
	}

	getSubtitleProviders(): SubtitleProvider[] {
		return this.subtitleProviders.getAll();
	}

	getSubtitleProviderStatus(): SubtitleProviderStatus[] {
		return this.subtitleProviders.getStatuses();
	}

	/** Whether any media analyzer is registered; callers can skip work whose only purpose is feeding analyzers. */
	hasAnalyzers(): boolean {
		return this.mediaAnalysis.hasAnalyzers();
	}

	async analyzeMedia(media: PluginMediaFile): Promise<MediaAnalysis> {
		return await this.mediaAnalysis.analyze(media);
	}

	clear(): void {
		this.plugins.clear();
		this.runtimeModes.clear();
		this.subtitleProviders.clear();
		this.providers.clear();
		this.mediaAnalysis.clear();
		this.uiManifests.clear();
		this.reloads.clear();
		this.reloadTotal = 0;
		this.workerTerminations = 0;
		this.cspCache = null;
	}

	setUiManifest(pluginId: string, manifest: PluginUiManifest): void {
		// One global browser custom-element registry: two plugins claiming one tag
		// must fail the load with a diagnosable error, not render the wrong element.
		const incomingTags = collectUiManifestTags(manifest);
		if (incomingTags.size > 0) {
			for (const [otherId, otherManifest] of this.uiManifests) {
				if (otherId === pluginId) continue;

				for (const tag of collectUiManifestTags(otherManifest)) {
					if (incomingTags.has(tag)) {
						throw new DomainError("validation", `Plugin "${pluginId}" and plugin "${otherId}" both declare the custom element "${tag}"`, {
							code: "plugin.element_conflict",
							params: { plugin: pluginId, otherPlugin: otherId, tag },
						});
					}
				}
			}
		}

		this.uiManifests.set(pluginId, manifest);
	}

	getUiManifest(pluginId: string): PluginUiManifest | undefined {
		return this.uiManifests.get(pluginId);
	}

	/**
	 * UI manifests of enabled plugins, minus whatever an administrator switched
	 * off (`hiddenByPlugin`), with admin-only surfaces removed for non-admin
	 * callers. Tabs and slot actions that target a filtered surface are dropped
	 * too, so the host never renders a dangling link. Seasonal events outside their
	 * date range are left out, so no client compares dates itself.
	 */
	getUiManifestsForRole(
		isAdmin: boolean,
		hiddenByPlugin?: ReadonlyMap<string, ReadonlySet<string>>,
		today: Date = new Date(),
	): Record<string, PluginUiManifest> {
		const result: Record<string, PluginUiManifest> = {};
		for (const [pluginId, manifest] of this.uiManifests) {
			// Disabled plugins disappear from the UI surface entirely.
			if (this.plugins.get(pluginId)?.state !== "enabled") continue;

			const hidden = hiddenByPlugin?.get(pluginId);
			if (hidden?.has(PLUGIN_UI_MASTER_KEY)) continue;

			const running = filterRunningSeasonalEvents(manifest, today);
			const visible = hidden ? applyUiOverrides(running, hidden) : running;
			result[pluginId] = isAdmin ? visible : filterUiManifestForRole(visible);
		}

		return result;
	}

	/** One successful activation: the first cycle is the baseline, every later one is a reload. */
	private recordLoadCycle(pluginId: string): void {
		const previous = this.reloads.get(pluginId);
		if (previous === undefined) {
			this.reloads.set(pluginId, 0);
			return;
		}

		this.reloads.set(pluginId, previous + 1);
		this.reloadTotal += 1;
	}

	private transition(pluginId: string, state: "enabled" | "disabled"): void {
		const runtime = this.requirePlugin(pluginId);
		runtime.state = state;
		runtime.error = undefined;
		runtime.errorCode = undefined;
		runtime.failurePhase = undefined;
	}

	private requirePlugin(pluginId: string): PluginRuntime {
		const runtime = this.plugins.get(pluginId);
		if (!runtime || runtime.state === "failed")
			throw new DomainError("validation", `Plugin ${pluginId} is not registered`, {
				code: "plugin.not_registered",
				params: { plugin: pluginId },
			});

		return runtime;
	}
}

export const pluginRegistry = new PluginRegistry();
