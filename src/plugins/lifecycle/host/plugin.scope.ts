import type { ErrorCode } from "@reelvault/sdk/common";
import {
	type MediaAnalyzer,
	type MetadataProvider,
	PLUGIN_ROUTE_ACCESS_LEVEL_SET,
	type PluginAccessPolicy,
	type PluginCapabilityName,
	type PluginEnqueueOptions,
	type PluginEventName,
	type PluginHost,
	type PluginHttpRoute,
	type PluginJobBatchItem,
	type PluginJobBatchOptions,
	type PluginJobDefinition,
	type PluginJobHandle,
	type PluginManifest,
	type PluginNotificationChannel,
	type PluginOperationId,
	type PluginRouteAccess,
	type PluginScheduledTaskDefinition,
	type PluginUiManifest,
	type SubtitleProvider,
} from "@reelvault/sdk/plugin";

import { serverConfig } from "@/config/server/server.config";
import { fetchForPlugin } from "@/plugins/capabilities/plugin.http";
import { pluginJobsService, type RegisteredPluginJobIdentity, resolveJobTriggers } from "@/plugins/capabilities/plugin.jobs";
import { removePluginRuntime } from "@/plugins/lifecycle/plugin-runtime.service";
import { PluginEntityTable } from "@/plugins/lifecycle/registry/plugin-entity.registry";
import { registerNotificationChannel } from "@/plugins/runtime/notification-channel.registry";
import { closePluginRooms } from "@/plugins/runtime/plugin.rooms";
import { pluginRoutesRegistry } from "@/plugins/runtime/plugin.routes";
import { pluginAccessBus } from "@/system/extensions/plugin.access";
import { type ErasedPluginHandler, pluginEventBus } from "@/system/extensions/plugin.events";
import { type PluginCandidateHook, pluginHookBus, type PluginHookName } from "@/system/extensions/plugin.hooks";
import { pluginOperationBus, type PluginOperationRegistration } from "@/system/extensions/plugin.operations";
import { type ErasedPluginPlaybackAuthorization, pluginPlaybackBus } from "@/system/extensions/plugin.playback";
import { pluginServicesBus } from "@/system/extensions/plugin.services";
import { pluginWriteBus } from "@/system/extensions/plugin.write";
import { mapConcurrent } from "@/utils/async/promise.utils";
import { DomainError, errorMessage } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { scheduledTasksService } from "@/workers/scheduled-tasks.service";
import { normalizeTaskTriggers } from "@/workers/utils/worker-policy.utils";

/**
 * The host-facing slice of a scope — only the methods `createPluginHost` wires.
 * `subscribe` keeps the contravariant erased handler so every typed event handler
 * is accepted while staying assignable to the bus.
 */
export type PluginScopeApi = Pick<
	PluginScope,
	| "useCapability"
	| "hasCapability"
	| "getHttpHosts"
	| "getQuotas"
	| "registerNotificationChannelScope"
	| "registerPlaybackAuthorization"
	| "addAnalyzer"
	| "addProvider"
	| "addSubtitleProvider"
	| "addJob"
	| "addScheduledTask"
	| "addHttpRoute"
	| "enqueueJob"
	| "enqueueJobs"
	| "subscribe"
	| "subscribeHook"
	| "subscribeAccessPolicy"
	| "subscribeOperation"
	| "trackPolicyRule"
	| "trackRoomScope"
>;

export type { ErasedPluginHandler as PluginEventHandlerErased } from "@/system/extensions/plugin.events";

/** What one scope registered during setup, in the shape the manifest reconciliation compares. */
export interface PluginScopeRuntimeContributions {
	routes: Array<{ method: string; path: string; access: string }>;
	jobs: string[];
	events: string[];
	operations: Array<{ id: string; phase: string }>;
	providers: Array<{ id: string; kind: string }>;
}

interface ScopedPluginJob {
	kind: "job" | "task";
	definition: PluginJobDefinition;
	name: string;
	workerId: string;
	triggerIds: string[];
}

export class PluginScope {
	readonly logger = createLogger("PluginScope");
	private readonly providers = new PluginEntityTable<MetadataProvider>("provider");
	private readonly subtitleProviders = new PluginEntityTable<SubtitleProvider>("subtitle provider");
	private readonly analyzers = new PluginEntityTable<MediaAnalyzer>("media analyzer");
	private readonly scopedJobs: ScopedPluginJob[] = [];
	private readonly jobLookup = new Map<string, ScopedPluginJob>();
	private readonly workerIds = new Set<string>();
	private readonly usedTriggerIds = new Set<string>();
	private readonly httpRoutes: Array<PluginHttpRoute & { access: PluginRouteAccess }> = [];
	private jobCounter = 0;
	private taskCounter = 0;
	private jobCount = 0;
	private taskCount = 0;
	/** Namespaced worker ids registered for this scope — the only ids teardown may unregister. */
	private readonly registeredJobIds = new Set<string>();

	/** Operation contributions as registered, for the manifest reconciliation. */
	private readonly operations: Array<{ id: string; phase: string }> = [];
	/** Event names this scope subscribed to, for the manifest reconciliation. */
	private readonly eventNames: string[] = [];
	private readonly routeKeys = new Set<string>();
	private readonly unsubscribers: Array<() => void> = [];
	private declaredCapabilities: ReadonlySet<PluginCapabilityName> | null = null;
	/** Capabilities the administrator granted; null with the legacy flag means all declarations are usable. */
	private grantedCapabilities: ReadonlySet<PluginCapabilityName> | null = null;
	private legacyGrant = true;
	/** Set once teardown starts; every capability use after that is refused. */
	private disposed = false;
	private uiManifestData?: PluginUiManifest | undefined;
	private httpHosts: readonly string[] | undefined = undefined;
	private quotas: PluginManifest["quotas"];
	private pluginId?: string | undefined;
	private runtimeDirectory?: string | undefined;

	setRuntimeDirectory(directory: string): void {
		this.runtimeDirectory = directory;
	}

	getRuntimeDirectory(): string | undefined {
		return this.runtimeDirectory;
	}

	setDeclaredCapabilities(capabilities: readonly PluginCapabilityName[]): void {
		this.declaredCapabilities = new Set(capabilities);
	}

	/**
	 * The outbound hosts the manifest declares. A v2 manifest without hosts sets
	 * an empty list, which grants no host; `undefined` (a legacy v1 manifest, or
	 * no declaration at all) leaves the fetch unrestricted by the manifest.
	 */
	setHttpHosts(hosts: readonly string[] | undefined): void {
		this.httpHosts = hosts;
	}

	getHttpHosts(): readonly string[] | undefined {
		return this.httpHosts;
	}

	/** The v2 manifest's resource limits, or undefined for a legacy manifest without quotas. */
	setQuotas(quotas: PluginManifest["quotas"]): void {
		this.quotas = quotas;
	}

	getQuotas(): PluginManifest["quotas"] {
		return this.quotas;
	}

	/** Binds the consent the loader resolved before the plugin's setup() can use any capability. */
	setGrant(capabilities: readonly PluginCapabilityName[], legacy: boolean): void {
		this.grantedCapabilities = new Set(capabilities);
		this.legacyGrant = legacy;
	}

	useCapability(capability: PluginCapabilityName): void {
		// A retained host must not keep writing after unload: fail closed before any side effect.
		if (this.disposed) {
			throw new DomainError("forbidden", `Plugin scope is disposed; capability '${capability}' is no longer usable`, {
				code: "plugin.scope_disposed",
				params: { capability },
			});
		}
		// Fail fast: a missing declaration must stop real side effects at registration time.
		if (this.declaredCapabilities && !this.declaredCapabilities.has(capability)) {
			throw new DomainError("validation", `Plugin uses capability '${capability}' that is missing from plugin.json`, {
				code: "plugin.capability_undeclared",
				params: { capability },
			});
		}
		if (!this.legacyGrant && this.grantedCapabilities && !this.grantedCapabilities.has(capability)) {
			throw new DomainError("validation", `Plugin uses capability '${capability}' that was not granted by an administrator`, {
				code: "plugin.capability_not_granted",
				params: { capability },
			});
		}
	}

	hasCapability(capability: PluginCapabilityName): boolean {
		if (!(this.declaredCapabilities?.has(capability) ?? false)) return false;

		return this.legacyGrant || (this.grantedCapabilities?.has(capability) ?? false);
	}

	/** Keeps the host's playback slot in the bus for the lifetime of this scope. */
	registerPlaybackAuthorization(pluginId: string, authorization: ErasedPluginPlaybackAuthorization): void {
		this.track(pluginPlaybackBus.register(pluginId, authorization));
	}

	/** Refuses one more registration once the plugin reaches its cap; the code names the kind of entry for the admin. */
	private assertUnderLimit(code: ErrorCode, registered: number, limit: number): void {
		if (registered < limit) return;

		throw new DomainError("validation", `Plugin registration limit of ${limit} reached (${code})`, { code, params: { limit } });
	}

	private resolveJobName(name: string): string {
		const entry = this.jobLookup.get(name);
		if (entry) return entry.name;

		throw new DomainError("validation", `Plugin job ${name} is not registered`, {
			code: "plugin.job_not_registered",
			params: { job: name },
		});
	}

	private scopedWorkerId(localName: string): string {
		return this.pluginId ? pluginJobsService.namespace(this.pluginId, localName) : localName;
	}

	private taskWorkerId(rawId: string): string {
		if (!this.pluginId) return rawId;

		const prefix = `${this.pluginId}:`;

		return rawId.startsWith(prefix) ? rawId : `${prefix}${rawId}`;
	}

	private trackJob(entry: ScopedPluginJob, aliases: readonly string[] = []): void {
		this.scopedJobs.push(entry);
		this.workerIds.add(entry.workerId);
		this.jobLookup.set(entry.name, entry);
		this.jobLookup.set(entry.workerId, entry);
		for (const alias of aliases) this.jobLookup.set(alias, entry);
	}

	addProvider(provider: MetadataProvider): void {
		this.registerEntity("plugin.registration_limit.providers", this.providers, provider, "maxProviders");
	}

	addSubtitleProvider(provider: SubtitleProvider): void {
		this.registerEntity("plugin.registration_limit.subtitle_providers", this.subtitleProviders, provider, "maxSubtitleProviders");
	}

	addAnalyzer(analyzer: MediaAnalyzer): void {
		this.registerEntity("plugin.registration_limit.analyzers", this.analyzers, analyzer, "maxMediaAnalyzers");
	}

	/** Checks the per-kind registration limit and adds the entity to its table. */
	private registerEntity<T extends { id: string; name: string; version: string }>(
		code: ErrorCode,
		table: PluginEntityTable<T>,
		entity: T,
		limitKey: "maxProviders" | "maxSubtitleProviders" | "maxMediaAnalyzers",
	): void {
		this.assertUnderLimit(code, table.getAll().length, serverConfig.plugins.registration[limitKey]);
		table.register(undefined, [entity]);
	}

	private resolveJobIdentity(requestedName: string | undefined): { name: string; nextJobCounter: number } {
		if (requestedName !== undefined) return { name: requestedName, nextJobCounter: this.jobCounter };

		let next = this.jobCounter;
		let name: string;
		do {
			next += 1;
			name = `job-${next}`;
		} while (this.workerIds.has(this.scopedWorkerId(name)));

		return { name, nextJobCounter: next };
	}

	private resolveTaskIdentity(requestedId: string | undefined): {
		rawId: string;
		localName: string;
		workerId: string;
		nextTaskCounter: number;
	} {
		if (requestedId !== undefined) {
			const prefix = this.pluginId ? `${this.pluginId}:` : undefined;
			const localName = prefix && requestedId.startsWith(prefix) ? requestedId.slice(prefix.length) : requestedId;

			return { rawId: requestedId, localName, workerId: this.taskWorkerId(requestedId), nextTaskCounter: this.taskCounter };
		}

		let next = this.taskCounter;
		let rawId: string;
		do {
			next += 1;
			rawId = `task-${next}`;
		} while (this.workerIds.has(this.taskWorkerId(rawId)));

		return { rawId, localName: rawId, workerId: this.taskWorkerId(rawId), nextTaskCounter: next };
	}

	addScheduledTask(task: PluginScheduledTaskDefinition): void {
		if (typeof task !== "object" || typeof task.run !== "function") {
			throw new DomainError("validation", "Plugin scheduled task must have a run function", { code: "plugin.scheduled_task_invalid" });
		}
		if (task.id !== undefined && (typeof task.id !== "string" || task.id.length === 0)) {
			throw new DomainError("validation", "Plugin scheduled task id must be non-empty", { code: "plugin.scheduled_task_invalid" });
		}
		if (task.name !== undefined && (typeof task.name !== "string" || task.name.length === 0)) {
			throw new DomainError("validation", "Plugin scheduled task name must be non-empty", { code: "plugin.scheduled_task_invalid" });
		}

		const pluginId = this.pluginId ?? "";
		const identity = this.resolveTaskIdentity(task.id);
		if (this.workerIds.has(identity.workerId)) {
			throw new DomainError(
				"validation",
				`Plugin '${pluginId}' scheduled task registration failed: worker '${identity.workerId}' is already registered`,
				{ code: "plugin.scheduled_task_failed", params: { plugin: pluginId } },
			);
		}
		this.assertUnderLimit("plugin.registration_limit.scheduled_tasks", this.taskCount, serverConfig.plugins.registration.maxScheduledTasks);

		const normalized = normalizeTaskTriggers(task.defaultTriggers, this.usedTriggerIds);
		const definition: PluginJobDefinition = {
			name: identity.localName,
			title: task.name ?? identity.rawId,
			description: task.description,
			triggers: normalized.triggers,
			handler: () => task.run(),
		};
		this.taskCounter = identity.nextTaskCounter;
		this.taskCount += 1;
		this.trackJob(
			{
				kind: "task",
				definition,
				name: identity.localName,
				workerId: identity.workerId,
				triggerIds: normalized.ids,
			},
			[identity.rawId],
		);
	}

	addJob(job: PluginJobDefinition): RegisteredPluginJobIdentity {
		if (typeof job !== "object") {
			throw new DomainError("validation", "Plugin job registration failed: job definition must be an object.", {
				code: "plugin.job_invalid",
				params: { plugin: this.pluginId ?? "" },
			});
		}
		if (job.name !== undefined && (typeof job.name !== "string" || job.name.length === 0)) {
			throw new DomainError("validation", "Plugin job name must be non-empty", { code: "plugin.job_name_required" });
		}

		const identity = this.resolveJobIdentity(job.name);
		if (typeof job.handler !== "function") {
			throw new DomainError("validation", `Plugin job '${identity.name}' is missing a valid 'handler' function.`, {
				code: "plugin.job_handler_missing",
				params: { plugin: this.pluginId ?? "", job: identity.name },
			});
		}
		pluginJobsService.validateSchedule(job);

		const workerId = this.scopedWorkerId(identity.name);
		if (this.workerIds.has(workerId)) {
			throw new DomainError("validation", `Plugin job ${identity.name} is registered more than once`, {
				code: "plugin.job_duplicate",
				params: { job: identity.name },
			});
		}
		this.assertUnderLimit("plugin.registration_limit.jobs", this.jobCount, serverConfig.plugins.registration.maxJobs);

		const normalized = normalizeTaskTriggers(resolveJobTriggers(job), this.usedTriggerIds);
		const definition: PluginJobDefinition = { ...job, name: identity.name, triggers: normalized.triggers };
		this.jobCounter = identity.nextJobCounter;
		this.jobCount += 1;
		this.trackJob({
			kind: "job",
			definition,
			name: identity.name,
			workerId,
			triggerIds: normalized.ids,
		});

		return { id: workerId, name: identity.name, triggerIds: normalized.ids };
	}

	addHttpRoute(route: PluginHttpRoute): void {
		const access = route.access;
		if (!PLUGIN_ROUTE_ACCESS_LEVEL_SET.has(access)) {
			throw new DomainError("validation", "Plugin HTTP route access must be declared as 'admin', 'public' or 'user'", {
				code: "plugin.route_access_invalid",
				params: { method: route.method, path: route.path },
			});
		}

		const routeKey = `${route.method}:${route.path}`;
		if (this.routeKeys.has(routeKey)) {
			throw new DomainError("validation", `Plugin HTTP route ${route.method} ${route.path} is registered more than once`, {
				code: "plugin.route_duplicate",
				params: { method: route.method, path: route.path },
			});
		}

		this.assertUnderLimit("plugin.registration_limit.routes", this.httpRoutes.length, serverConfig.plugins.registration.maxHttpRoutes);
		this.httpRoutes.push({ ...route, access });
		this.routeKeys.add(routeKey);
	}

	async initializeProviders(config: PluginHost["config"]): Promise<void> {
		// Provider traffic is plugin traffic: the same capability, quota and declared-host gate as `host.http`.
		const providerHttp = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> =>
			await fetchForPlugin(this.pluginId ?? "unbound", this, input, init);
		const initialize = async (provider: MetadataProvider | SubtitleProvider): Promise<void> => {
			await provider.initialize({
				logger: createLogger(`Provider:${provider.id}`),
				http: providerHttp,
				config,
			});
		};
		const concurrency = serverConfig.plugins.lifecycle.loadConcurrency;
		// Both kinds initialize side by side: a provider and a subtitle provider
		// never overlap, so running them in two batches made every plugin wait
		// for the first batch before the second one started.
		await mapConcurrent([...this.providers.getAll(), ...this.subtitleProviders.getAll()], concurrency, initialize);
	}

	/** Binds the plugin id before setup() so host capabilities used there (e.g. notification channels) can namespace themselves. */
	bindPluginId(pluginId: string): void {
		this.pluginId = pluginId;
	}

	async registerJobs(pluginId: string): Promise<void> {
		this.pluginId = pluginId;
		const registered: string[] = [];
		try {
			const jobDefinitions = this.scopedJobs.filter((entry) => entry.kind === "job").map((entry) => entry.definition);
			if (jobDefinitions.length > 0) {
				const registrations = await pluginJobsService.register(pluginId, jobDefinitions);
				for (const registration of registrations) {
					this.registeredJobIds.add(registration.id);
					registered.push(registration.id);
				}
			}

			for (const entry of this.scopedJobs) {
				if (entry.kind !== "task") continue;
				try {
					const registration = await scheduledTasksService.register(pluginId, entry.definition);
					this.registeredJobIds.add(registration.id);
					registered.push(registration.id);
				} catch (error) {
					const message = errorMessage(error);
					this.logger.error(`Failed to register scheduled task '${entry.name}' for plugin '${pluginId}': ${message}`);
					throw new DomainError("validation", `Plugin '${pluginId}' scheduled task registration failed: ${message}`, {
						cause: error,
						code: "plugin.scheduled_task_failed",
						params: { plugin: pluginId },
					});
				}
			}
		} catch (error) {
			if (registered.length > 0) await pluginJobsService.unregister(registered);
			for (const id of registered) this.registeredJobIds.delete(id);
			throw error;
		}
	}

	registerHttpRoutes(pluginId: string): void {
		pluginRoutesRegistry.register(pluginId, this.httpRoutes);
		this.pluginId = pluginId;
	}

	async enqueueJob(pluginId: string, name: string, data: unknown, options?: PluginEnqueueOptions): Promise<PluginJobHandle> {
		const jobName = this.resolveJobName(name);

		return await pluginJobsService.enqueue(pluginId, jobName, data, options);
	}

	async enqueueJobs(
		pluginId: string,
		name: string,
		items: readonly PluginJobBatchItem[],
		commonOptions?: PluginJobBatchOptions,
	): Promise<PluginJobHandle[]> {
		const jobName = this.resolveJobName(name);

		return await pluginJobsService.enqueueMany(pluginId, jobName, items, commonOptions);
	}

	getProviders(): readonly MetadataProvider[] {
		return this.providers.getAll();
	}

	getAnalyzers(): readonly MediaAnalyzer[] {
		return this.analyzers.getAll();
	}

	getSubtitleProviders(): readonly SubtitleProvider[] {
		return this.subtitleProviders.getAll();
	}

	getProviderIds(): string[] {
		return this.providers.getIds();
	}

	getAnalyzerIds(): string[] {
		return this.analyzers.getIds();
	}

	getSubtitleProviderIds(): string[] {
		return this.subtitleProviders.getIds();
	}

	/** Registered job and scheduled-task names, in registration order — enqueue guards, status counts and contributions. */
	getJobNames(): string[] {
		return this.scopedJobs.map((entry) => entry.name);
	}

	/** Namespaced worker ids registered for this scope — the only ids teardown may drain or unregister. */
	getRegisteredJobIds(): string[] {
		return [...this.registeredJobIds];
	}

	setUiManifest(manifest: PluginUiManifest): void {
		this.uiManifestData = manifest;
	}

	getUiManifest(): PluginUiManifest | undefined {
		return this.uiManifestData;
	}

	/** What this scope registered during setup, in the shape the manifest reconciliation compares. */
	runtimeContributions(): PluginScopeRuntimeContributions {
		return {
			routes: this.httpRoutes.map((route) => ({ method: route.method, path: route.path, access: route.access })),
			events: [...this.eventNames],
			jobs: this.getJobNames(),
			operations: [...this.operations],
			providers: [
				...this.providers.getAll().map((provider) => ({ id: provider.id, kind: "metadata" })),
				...this.subtitleProviders.getAll().map((provider) => ({ id: provider.id, kind: "subtitle" })),
				...this.analyzers.getAll().map((analyzer) => ({ id: analyzer.id, kind: "analyzer" })),
			],
		};
	}

	subscribe(pluginId: string, event: PluginEventName, handler: ErasedPluginHandler): void {
		this.track(pluginEventBus.on(pluginId, event, handler));
		this.eventNames.push(event);
	}

	subscribeHook<N extends PluginHookName>(pluginId: string, name: N, hook: PluginCandidateHook<N>): void {
		this.track(pluginHookBus.register(pluginId, name, hook));
	}

	subscribeAccessPolicy(pluginId: string, policy: PluginAccessPolicy): void {
		this.track(pluginAccessBus.register(pluginId, policy));
	}

	/** Registers one typed operation contribution and remembers how to remove it on cleanup. */
	subscribeOperation<TId extends PluginOperationId>(registration: PluginOperationRegistration<TId>): void {
		this.track(pluginOperationBus.register(registration));
		this.operations.push({ id: registration.id, phase: registration.phase });
	}

	/** A plugin's profile policy rule leaves the editor when the plugin unloads; stored values stay. */
	trackPolicyRule(unregister: () => void): void {
		this.track(unregister);
	}

	/** Remembers an unsubscribe function so `cleanup` can run it. */
	private track(unsubscribe: () => void): void {
		this.unsubscribers.push(unsubscribe);
	}

	registerNotificationChannelScope(channel: PluginNotificationChannel): void {
		if (!this.pluginId)
			throw new DomainError("validation", "Notification channel registered before plugin scope bind", { code: "plugin.scope_not_bound" });

		this.track(registerNotificationChannel(this.pluginId, channel));
	}

	/** Registers the plugin's rooms for teardown when this scope unloads. */
	trackRoomScope(pluginId: string): void {
		this.track(() => closePluginRooms(pluginId));
	}

	async cleanup(): Promise<void> {
		this.disposed = true;

		for (const unsubscribe of this.unsubscribers.toReversed()) unsubscribe();
		if (this.pluginId) {
			pluginWriteBus.offPlugin(this.pluginId);
			pluginOperationBus.offPlugin(this.pluginId);
			// Service consumers are not reloaded: fail closed on the next require.
			pluginServicesBus.offPlugin(this.pluginId);
		}

		await removePluginRuntime(this.runtimeDirectory);
		this.runtimeDirectory = undefined;
		if (this.pluginId) pluginRoutesRegistry.unregisterPlugin(this.pluginId);

		// Jobs and tasks both land in `registeredJobIds` via the plugin-jobs path; unregistering it removes each id once.
		if (this.registeredJobIds.size > 0) {
			await pluginJobsService.unregister([...this.registeredJobIds]);
			this.registeredJobIds.clear();
		}

		await mapConcurrent(
			[...this.providers.getAll(), ...this.subtitleProviders.getAll(), ...this.analyzers.getAll()].toReversed(),
			serverConfig.plugins.lifecycle.disposeConcurrency,
			async (entity) => {
				try {
					await entity.dispose?.();
				} catch (error) {
					this.logger.error("Plugin capability disposal failed", error, { pluginId: this.pluginId, entityId: entity.id });
				}
			},
		);
	}
}
