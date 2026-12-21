import { PLUGIN_MAX_JOB_ATTEMPTS, PLUGIN_MAX_JOB_TIMEOUT_MS, type TaskTrigger } from "@reelvault/sdk/common";
import {
	PLUGIN_BACKOFF_TYPE_SET,
	type PluginEnqueueOptions,
	type PluginJobBatchItem,
	type PluginJobBatchOptions,
	type PluginJobDefinition,
	type PluginJobHandle,
	type PluginJobRegistration,
} from "@reelvault/sdk/plugin";

import { resourceAllocator } from "@/system/resource-allocator.service";
import { DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { clamp } from "@/utils/math/math.utils";
import { isNonEmptyString } from "@/utils/types/type.utils";
import { anyAttachedToOperation, attachedToOperation, enqueueWithOperation } from "@/workers/core/worker-operation.service";
import { assertCronExpression, normalizeTaskTriggers } from "@/workers/utils/worker-policy.utils";
import { workerService } from "@/workers/worker.service";

/** Server-owned identity of one job registered in a plugin scope. */
export interface RegisteredPluginJobIdentity {
	readonly id: string;
	readonly name: string;
	readonly triggerIds: readonly string[];
}

interface PluginJobRegistrationState {
	workerIds: Set<string>;
	triggerIds: Set<string>;
}

/** Triggers that run a job: top-level `triggers` wins over the legacy schedule fields. */
export function resolveJobTriggers<TData, TResult>(
	job: Pick<PluginJobDefinition<TData, TResult>, "triggers" | "schedule">,
): readonly TaskTrigger[] | undefined {
	return job.triggers ?? job.schedule?.triggers ?? job.schedule?.defaultTriggers;
}

function namespacedId(pluginId: string, jobName: string): string {
	return `${pluginId}:${jobName}`;
}

/** Floors an optional job option and clamps it into `[min, max]`; an absent or non-finite option stays absent. */
function clampJobOption(value: number | undefined, min: number, max: number): number | undefined {
	if (value === undefined || !Number.isFinite(value)) return undefined;

	return clamp(Math.floor(value), min, max);
}

function invalidJobOption(pluginId: string, option: string, value: unknown): DomainError {
	return new DomainError("validation", `Plugin '${pluginId}' job enqueue option '${option}' is invalid.`, {
		code: "plugin.job_options_invalid",
		params: { plugin: pluginId, option, value: String(value) },
	});
}

/** Validates one backoff and returns its normalized (floored, non-negative) form; an absent backoff stays absent. */
function validateBackoff(pluginId: string, backoff: PluginEnqueueOptions["backoff"]): PluginEnqueueOptions["backoff"] {
	if (!backoff) return undefined;
	if (!PLUGIN_BACKOFF_TYPE_SET.has(backoff.type)) throw invalidJobOption(pluginId, "backoff.type", backoff.type);
	if (!Number.isFinite(backoff.delayMs)) throw invalidJobOption(pluginId, "backoff.delayMs", backoff.delayMs);

	return { type: backoff.type, delayMs: Math.max(0, Math.floor(backoff.delayMs)) };
}

/**
 * Enqueue-time twin of the registration clamp: a plugin cannot raise its retry
 * budget past the cap, and a non-finite value is refused instead of reaching
 * the queue as an invalid attempt or backoff count.
 */
function normalizeEnqueueOptions(pluginId: string, options: PluginEnqueueOptions | undefined): PluginEnqueueOptions | undefined {
	if (!options) return undefined;

	const { attempts, backoff } = options;
	if (attempts !== undefined && !Number.isFinite(attempts)) throw invalidJobOption(pluginId, "attempts", attempts);
	const normalizedBackoff = validateBackoff(pluginId, backoff);

	const normalized: PluginEnqueueOptions = { ...options };
	if (attempts !== undefined) normalized.attempts = clamp(Math.floor(attempts), 1, PLUGIN_MAX_JOB_ATTEMPTS);
	if (normalizedBackoff) normalized.backoff = normalizedBackoff;

	return normalized;
}

function validatePluginJobSchedule(job: PluginJobDefinition): void {
	if (job.schedule?.cron) assertCronExpression(job.schedule.cron);
}

/** Worker ids and trigger ids already owned by the plugin, so generated identities never collide. */
function registrationState(pluginId: string): PluginJobRegistrationState {
	const workerIds = new Set<string>();
	const triggerIds = new Set<string>();
	const prefix = `${pluginId}:`;
	for (const definition of workerService.getDefinitions()) {
		// Generated plugin identities are namespaced, so only this plugin's workers can collide with them.
		if (definition.id !== pluginId && !definition.id.startsWith(prefix)) continue;

		workerIds.add(definition.id);
		for (const trigger of definition.defaultTriggers ?? []) {
			if (trigger.id !== undefined && trigger.id.length > 0) triggerIds.add(trigger.id);
		}
	}

	return { workerIds, triggerIds };
}

function nextJobName(pluginId: string, workerIds: ReadonlySet<string>): string {
	let counter = 0;
	let name: string;
	do {
		counter += 1;
		name = `job-${counter}`;
	} while (workerIds.has(namespacedId(pluginId, name)));

	return name;
}

async function enqueuePluginJob(pluginId: string, name: string, data: unknown, options?: PluginEnqueueOptions): Promise<PluginJobHandle> {
	if (!isNonEmptyString(name)) {
		throw new DomainError("validation", `Plugin '${pluginId}' failed to enqueue job: 'name' must be a non-empty string.`, {
			code: "plugin.job_name_required",
		});
	}

	const normalizedOptions = normalizeEnqueueOptions(pluginId, options);
	const namespacedName = namespacedId(pluginId, name);
	const { result: queuedItem } = await enqueueWithOperation(
		{ type: namespacedName, reference: normalizedOptions?.reference ?? { type: "plugin", id: pluginId } },
		(opId, intakeOptions) => workerService.addItem(namespacedName, data, { ...normalizedOptions, operationId: opId }, intakeOptions),
		{
			operationId: normalizedOptions?.operationId,
			// A dedupe hit keeps the existing row (and its operation) — drop the
			// fresh operation instead of leaving an empty `pending` one behind.
			isAttached: attachedToOperation,
		},
	);

	// Report the queued row's own operation: on a dedupe hit that is the
	// existing job's operation, not the fresh (possibly just dropped) one.
	return { id: queuedItem.id, name, operationId: queuedItem.operationId ?? undefined };
}

async function enqueueManyPluginJobs(
	pluginId: string,
	name: string,
	items: readonly PluginJobBatchItem[],
	commonOptions?: PluginJobBatchOptions,
): Promise<PluginJobHandle[]> {
	if (!isNonEmptyString(name)) {
		throw new DomainError("validation", `Plugin '${pluginId}' failed to enqueue jobs: 'name' must be a non-empty string.`, {
			code: "plugin.job_name_required",
		});
	}

	if (items.length === 0) return [];

	// Validate the whole batch before the first insert: one invalid item must
	// not leave the rest half-enqueued under a rolled-back operation.
	const normalizedItems = items.map((item) => ({
		data: item.data,
		options: normalizeEnqueueOptions(pluginId, item.options),
	}));

	const namespacedName = namespacedId(pluginId, name);
	const { result: queuedItems } = await enqueueWithOperation(
		{ type: namespacedName, reference: commonOptions?.reference ?? { type: "plugin", id: pluginId } },
		(opId, intakeOptions) =>
			workerService.addItems(
				namespacedName,
				normalizedItems.map((item) => ({
					data: item.data,
					options: {
						...item.options,
						operationId: item.options?.operationId ?? opId,
					},
				})),
				intakeOptions,
			),
		{
			operationId: commonOptions?.operationId,
			// Only drop the fresh operation when every item deduped onto others.
			isAttached: anyAttachedToOperation,
		},
	);

	// Queued rows arrive inserted-first with dedupe fetch-backs appended, so
	// they are not in input order. A dedupe key resolves to its one active
	// row — the row this batch inserted or the pre-existing one it deduped
	// onto — while rows without a key keep input order. Each handle reports
	// its row's own operation: a dedupe hit belongs to the existing job's
	// operation, not this batch's (which may have been dropped as orphaned).
	const queuedByDedupeKey = new Map<string, (typeof queuedItems)[number]>();
	const queuedWithoutDedupe: typeof queuedItems = [];
	for (const queued of queuedItems) {
		if (queued.dedupeKey) queuedByDedupeKey.set(queued.dedupeKey, queued);
		else queuedWithoutDedupe.push(queued);
	}

	let nextWithoutDedupe = 0;
	const handles: PluginJobHandle[] = [];
	for (const item of items) {
		const dedupeKey = item.options?.dedupeKey;
		const queued = dedupeKey ? queuedByDedupeKey.get(dedupeKey) : queuedWithoutDedupe[nextWithoutDedupe++];
		if (!queued) {
			// The active row went terminal between the dedupe race and its
			// fetch-back, so this item queued nothing (mirrors the worker queue).
			throw new DomainError("conflict", `Failed to enqueue item for worker "${namespacedName}"`, { code: "worker.enqueue_failed" });
		}

		handles.push({ id: queued.id, name, operationId: queued.operationId ?? undefined });
	}

	return handles;
}

function registerJobWithState<TData, TResult>(
	pluginId: string,
	job: PluginJobDefinition<TData, TResult>,
	state: PluginJobRegistrationState,
): PluginJobRegistration<TData> {
	if (typeof job !== "object") {
		throw new DomainError("validation", `Plugin '${pluginId}' job registration failed: job definition must be an object.`, {
			code: "plugin.job_invalid",
			params: { plugin: pluginId },
		});
	}

	if (job.name !== undefined && (typeof job.name !== "string" || job.name.length === 0)) {
		throw new DomainError("validation", `Plugin '${pluginId}' job registration failed: 'name' must be a non-empty string.`, {
			code: "plugin.job_name_required",
		});
	}

	const name = job.name ?? nextJobName(pluginId, state.workerIds);
	if (typeof job.handler !== "function") {
		throw new DomainError("validation", `Plugin '${pluginId}' job '${name}' is missing a valid 'handler' function.`, {
			code: "plugin.job_handler_missing",
			params: { plugin: pluginId, job: name },
		});
	}

	validatePluginJobSchedule(job);

	const workerId = namespacedId(pluginId, name);
	if (state.workerIds.has(workerId)) {
		throw new DomainError("validation", `Plugin job ${name} is registered more than once`, {
			code: "plugin.job_duplicate",
			params: { job: name },
		});
	}

	const { triggers, ids } = normalizeTaskTriggers(resolveJobTriggers(job), state.triggerIds);
	workerService.registerWorker({
		id: workerId,
		name: job.title ?? name,
		description: job.description,
		category: "plugins",
		defaultTriggers: triggers,
		concurrency: clampJobOption(job.options?.concurrency, 1, resourceAllocator.getWorkerConcurrencyCeiling(workerId)),
		timeoutMs: clampJobOption(job.options?.timeoutMs, 1, PLUGIN_MAX_JOB_TIMEOUT_MS),
		attempts: clampJobOption(job.options?.attempts, 1, PLUGIN_MAX_JOB_ATTEMPTS),
		backoff: validateBackoff(pluginId, job.options?.backoff),
		removeOnComplete: job.options?.removeOnComplete,
		removeOnFail: job.options?.removeOnFail,
		schedule: job.schedule?.cron ? { cron: job.schedule.cron, data: job.schedule.data } : undefined,
		// Jobs run with no plugin request context, so host.history is unavailable.
		// Accumulate events into plugin storage instead of reading history here.
		handler: async (item) =>
			await job.handler({
				taskId: item.taskId,
				name,
				data: item.data,
				attempt: item.attempt,
				signal: item.signal,
				logger: item.logger,
				operationId: item.operationId,
				updateProgress: item.updateProgress,
			}),
	});
	state.workerIds.add(workerId);

	return {
		id: workerId,
		name,
		triggerIds: ids,
		enqueue: (data, options) => enqueuePluginJob(pluginId, name, data, options),
		enqueueMany: (items, commonOptions) => enqueueManyPluginJobs(pluginId, name, items, commonOptions),
	};
}

export const pluginJobsService = {
	serviceName: "PluginJobsService",
	logger: createLogger("PluginJobsService"),

	namespace(pluginId: string, jobName: string): string {
		return namespacedId(pluginId, jobName);
	},

	validateSchedule(job: PluginJobDefinition): void {
		validatePluginJobSchedule(job);
	},

	async register<TData = unknown, TResult = unknown>(
		pluginId: string,
		jobs: ReadonlyArray<PluginJobDefinition<TData, TResult>>,
	): Promise<Array<PluginJobRegistration<TData>>> {
		const state = registrationState(pluginId);
		const registrations: Array<PluginJobRegistration<TData>> = [];
		try {
			for (const job of jobs) registrations.push(registerJobWithState(pluginId, job, state));

			return registrations;
		} catch (error) {
			// Roll back the jobs registered before the failure — otherwise they leak
			// (the caller never receives the partial handle list to clean up).
			await pluginJobsService.unregister(registrations.map((registration) => registration.id));
			throw error;
		}
	},

	registerJob<TData = unknown, TResult = unknown>(
		pluginId: string,
		job: PluginJobDefinition<TData, TResult>,
	): Promise<PluginJobRegistration<TData>> {
		return Promise.resolve(registerJobWithState(pluginId, job, registrationState(pluginId)));
	},

	async enqueue(pluginId: string, name: string, data: unknown, options?: PluginEnqueueOptions): Promise<PluginJobHandle> {
		return await enqueuePluginJob(pluginId, name, data, options);
	},

	async enqueueMany(
		pluginId: string,
		name: string,
		items: readonly PluginJobBatchItem[],
		commonOptions?: PluginJobBatchOptions,
	): Promise<PluginJobHandle[]> {
		return await enqueueManyPluginJobs(pluginId, name, items, commonOptions);
	},

	async unregister(names: readonly string[]): Promise<void> {
		for (const name of [...names].toReversed()) await workerService.unregisterWorker(name);
	},
};
