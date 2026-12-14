import type { ErrorCode, Logger, PluginMediaFile } from "@reelvault/sdk/common";
import type {
	ConfigDefinition,
	MediaAnalysis,
	MediaAnalyzer,
	MetadataProvider,
	PluginLoadPhase,
	PluginManifest,
	PluginRuntime,
	PluginStatus,
	PluginUiManifest,
	ProviderStatus,
	SubtitleProvider,
	SubtitleProviderStatus,
} from "@reelvault/sdk/plugin";
import { DomainError, errorMessage } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { createPluginStatus, pluginErrorCode } from "./plugin.status";
import { applyUiOverrides, PLUGIN_UI_MASTER_KEY } from "./plugin-ui-contributions.utils";
import { MediaAnalysisFanout } from "./registry/media-analysis.fanout";
import { PluginEntityTable } from "./registry/plugin-entity.registry";
import { collectUiManifestTags, filterRunningSeasonalEvents, filterUiManifestForRole } from "./registry/ui-manifest.utils";

interface FailedPlugin {
	id: string;
	name: string;
	version: string;
	description?: string | undefined;
	error: string;
	errorCode: ErrorCode;
	failurePhase?: PluginLoadPhase | undefined;
	/** Kept so a plugin that fails to load can still be configured and reloaded. */
	configDefinition?: ConfigDefinition | undefined;
}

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

export class PluginRegistry {
	readonly logger: Logger = createLogger("PluginRegistry");
	private readonly plugins = new Map<string, PluginRuntime>();
	private readonly subtitleProviders = new PluginEntityTable<SubtitleProvider>("Subtitle provider");
	private readonly providers = new PluginEntityTable<MetadataProvider>("Provider", { sortById: true });
	private readonly mediaAnalysis = new MediaAnalysisFanout();
	private readonly failures = new Map<string, FailedPlugin>();
	private readonly uiManifests = new Map<string, PluginUiManifest>();
	/** Admin choice per plugin id: its declared CSP sources are not applied. Survives reloads; uninstall clears it. */
	private readonly cspDisabledPlugins = new Set<string>();
	/** Bumped on every register/unregister so provider-scoped caches keyed by ids are invalidated on reload. */
	private generation = 0;
	/** Merged plugin CSP sources, keyed by the generation they were computed for. */
	private cspCache: { generation: number; directives: Record<string, string[]> } | null = null;

	begin(manifest: PluginManifest): void {
		if (this.plugins.has(manifest.id)) throw alreadyRegistered(manifest.id);

		this.plugins.set(manifest.id, {
			manifest,
			state: "discovered",
			providerIds: [],
			subtitleProviderIds: [],
			analyzerIds: [],
			jobNames: [],
			failurePhase: "manifest",
		});
		this.failures.delete(manifest.id);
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
		if (existing && (existing.plugin || !PRE_ACTIVATION_STATES.has(existing.state))) {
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
		this.failures.delete(pluginId);
		this.generation += 1;
		this.providers.register(pluginId, providers);
		this.mediaAnalysis.register(pluginId, analyzers);
		this.subtitleProviders.register(pluginId, subtitleProviders);
	}

	enable(pluginId: string): void {
		this.transition(pluginId, "enabled");
	}

	disable(pluginId: string): void {
		this.transition(pluginId, "disabled");
	}

	fail(pluginId: string, error: unknown, configDefinition?: ConfigDefinition): void {
		const runtime = this.requirePlugin(pluginId);
		runtime.state = "failed";
		runtime.error = errorMessage(error);
		runtime.failurePhase ??= "activation";
		runtime.errorCode = pluginErrorCode(error, runtime.failurePhase);
		if (configDefinition) runtime.configDefinition = configDefinition;
	}

	recordFailure(
		manifest: Pick<PluginManifest, "id" | "name" | "version" | "description">,
		error: unknown,
		failurePhase?: PluginLoadPhase,
		configDefinition?: ConfigDefinition,
	): void {
		this.storeFailure(manifest, {
			message: errorMessage(error),
			code: pluginErrorCode(error, failurePhase),
			failurePhase,
			configDefinition,
		});
	}

	private storeFailure(
		manifest: Pick<PluginManifest, "id" | "name" | "version" | "description">,
		failure: {
			message: string;
			code: ErrorCode;
			failurePhase: PluginLoadPhase | undefined;
			configDefinition: ConfigDefinition | undefined;
		},
	): void {
		this.failures.set(manifest.id, {
			id: manifest.id,
			name: manifest.name,
			version: manifest.version,
			description: manifest.description,
			error: failure.message,
			errorCode: failure.code,
			failurePhase: failure.failurePhase,
			...(failure.configDefinition ? { configDefinition: failure.configDefinition } : {}),
		});
	}

	/** Forgets a recorded load failure, e.g. before the plugin is retried or after it was fixed. */
	clearFailure(pluginId: string): void {
		this.failures.delete(pluginId);
	}

	unregister(pluginId: string, preserveFailure = false): boolean {
		const runtime = this.plugins.get(pluginId);
		if (!runtime) return false;

		if (preserveFailure && runtime.error) {
			this.storeFailure(runtime.manifest, {
				message: runtime.error,
				code: runtime.errorCode ?? pluginErrorCode(runtime.error, runtime.failurePhase),
				failurePhase: runtime.failurePhase,
				configDefinition: runtime.configDefinition,
			});
		}

		runtime.state = "unloaded";
		this.generation += 1;
		this.plugins.delete(pluginId);
		this.uiManifests.delete(pluginId);
		this.providers.removeForPlugin(pluginId);
		this.mediaAnalysis.removeForPlugin(pluginId);
		this.subtitleProviders.removeForPlugin(pluginId);
		this.logger.info("Plugin unregistered", { pluginId });

		return true;
	}

	get(pluginId: string): PluginRuntime | undefined {
		return this.plugins.get(pluginId);
	}

	/**
	 * Config definition of a loaded or failed plugin. A failed load must stay
	 * configurable — the admin fixes the values, then reloads the plugin.
	 */
	getConfigDefinition(pluginId: string): ConfigDefinition | undefined {
		return this.plugins.get(pluginId)?.configDefinition ?? this.failures.get(pluginId)?.configDefinition;
	}

	/** Monotonic counter of register/unregister events — used to epoch provider caches. */
	getGeneration(): number {
		return this.generation;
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

	getAll(): PluginRuntime[] {
		return [...this.plugins.values()];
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
				errorCode: runtime.errorCode,
				failurePhase: runtime.failurePhase,
			}),
		);
	}

	getFailedStatuses(): PluginStatus[] {
		return [...this.failures.values()].map((failure) =>
			createPluginStatus({
				id: failure.id,
				name: failure.name,
				version: failure.version,
				state: "failed",
				errorCode: failure.errorCode,
				description: failure.description,
				failurePhase: failure.failurePhase,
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
		this.subtitleProviders.clear();
		this.providers.clear();
		this.mediaAnalysis.clear();
		this.failures.clear();
		this.uiManifests.clear();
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

	private transition(pluginId: string, state: "enabled" | "disabled"): void {
		const runtime = this.requirePlugin(pluginId);
		runtime.state = state;
		runtime.error = undefined;
		runtime.errorCode = undefined;
		runtime.failurePhase = undefined;
	}

	private requirePlugin(pluginId: string): PluginRuntime {
		const runtime = this.plugins.get(pluginId);
		if (!runtime)
			throw new DomainError("validation", `Plugin ${pluginId} is not registered`, {
				code: "plugin.not_registered",
				params: { plugin: pluginId },
			});

		return runtime;
	}
}

export const pluginRegistry = new PluginRegistry();
