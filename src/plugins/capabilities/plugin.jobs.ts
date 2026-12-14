import type { PluginEnqueueOptions, PluginJobDefinition, PluginJobHandle } from "@reelvault/sdk/plugin";
import { resourceAllocator } from "@/system/resource-allocator.service";
import { DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { clamp } from "@/utils/math/math.utils";
import { isNonEmptyString } from "@/utils/types/type.utils";
import { anyAttachedToOperation, attachedToOperation, enqueueWithOperation } from "@/workers/core/worker-operation.service";
import { assertCronExpression } from "@/workers/utils/worker-policy.utils";
import { workerService } from "@/workers/worker.service";

/** Absolute cap on a plugin-declared job timeout (24h) — a job must not stall a slot forever. */
const MAX_PLUGIN_JOB_TIMEOUT_MS = 24 * 60 * 60 * 1000;
/** A plugin may retry, but not enough times to overflow the retry deadline or keep history forever. */
const MAX_PLUGIN_JOB_ATTEMPTS = 25;

/** One entry of a plugin job batch (`jobs.enqueueMany` / `scope.enqueueJobs`). */
export interface PluginJobBatchItem {
	data: unknown;
	options?: PluginEnqueueOptions;
}

/** Operation/reference overrides applied to a whole plugin job batch. */
export interface PluginJobBatchOptions {
	operationId?: string;
	reference?: { type: string; id: string };
}

/** Floors an optional job option and clamps it into `[min, max]`; an absent or non-finite option stays absent. */
function clampJobOption(value: number | undefined, min: number, max: number): number | undefined {
	if (value === undefined || !Number.isFinite(value)) return undefined;

	return clamp(Math.floor(value), min, max);
}

const PLUGIN_BACKOFF_TYPES: ReadonlySet<string> = new Set(["fixed", "exponential"]);

function invalidJobOption(pluginId: string, option: string, value: unknown): DomainError {
	return new DomainError("validation", `Plugin '${pluginId}' job enqueue option '${option}' is invalid.`, {
		code: "plugin.job_options_invalid",
		params: { plugin: pluginId, option, value: String(value) },
	});
}

/** Validates one backoff and returns its normalized (floored, non-negative) form; an absent backoff stays absent. */
function validateBackoff(pluginId: string, backoff: PluginEnqueueOptions["backoff"]): PluginEnqueueOptions["backoff"] {
	if (!backoff) return undefined;
	if (!PLUGIN_BACKOFF_TYPES.has(backoff.type)) throw invalidJobOption(pluginId, "backoff.type", backoff.type);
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
	if (attempts !== undefined) normalized.attempts = clamp(Math.floor(attempts), 1, MAX_PLUGIN_JOB_ATTEMPTS);
	if (normalizedBackoff) normalized.backoff = normalizedBackoff;

	return normalized;
}

export const pluginJobsService = {
	serviceName: "PluginJobsService",
	logger: createLogger("PluginJobsService"),

	namespace(pluginId: string, jobName: string): string {
		return `${pluginId}:${jobName}`;
	},

	validateSchedule(job: PluginJobDefinition): void {
		if (job.schedule?.cron) assertCronExpression(job.schedule.cron);
	},

	async register(pluginId: string, jobs: readonly PluginJobDefinition[]): Promise<string[]> {
		const names: string[] = [];
		try {
			for (const job of jobs) {
				if (typeof job !== "object") {
					throw new DomainError("validation", `Plugin '${pluginId}' job registration failed: job definition must be an object.`, {
						code: "plugin.job_invalid",
						params: { plugin: pluginId },
					});
				}

				if (!job.name || typeof job.name !== "string") {
					throw new DomainError("validation", `Plugin '${pluginId}' job registration failed: 'name' is required.`, {
						code: "plugin.job_name_required",
					});
				}

				if (typeof job.handler !== "function") {
					throw new DomainError("validation", `Plugin '${pluginId}' job '${job.name}' is missing a valid 'handler' function.`, {
						code: "plugin.job_handler_missing",
						params: { plugin: pluginId, job: job.name },
					});
				}

				pluginJobsService.validateSchedule(job);

				const name = pluginJobsService.namespace(pluginId, job.name);
				workerService.registerWorker({
					id: name,
					name: job.title ?? job.name,
					description: job.description,
					category: "plugins",
					defaultTriggers: job.schedule?.defaultTriggers,
					concurrency: clampJobOption(job.options?.concurrency, 1, resourceAllocator.getWorkerConcurrencyCeiling(name)),
					timeoutMs: clampJobOption(job.options?.timeoutMs, 1, MAX_PLUGIN_JOB_TIMEOUT_MS),
					attempts: clampJobOption(job.options?.attempts, 1, MAX_PLUGIN_JOB_ATTEMPTS),
					backoff: validateBackoff(pluginId, job.options?.backoff),
					removeOnComplete: job.options?.removeOnComplete,
					removeOnFail: job.options?.removeOnFail,
					schedule: job.schedule?.cron ? { cron: job.schedule.cron, data: job.schedule.data } : undefined,
					// Jobs run with no plugin request context, so host.history is unavailable.
					// Accumulate events into plugin storage instead of reading history here.
					handler: async (item) =>
						await job.handler({
							taskId: item.taskId,
							name: job.name,
							data: item.data,
							attempt: item.attempt,
							signal: item.signal,
							logger: item.logger,
							operationId: item.operationId,
							updateProgress: item.updateProgress,
						}),
				});
				names.push(name);
			}

			return names;
		} catch (error) {
			// Roll back the jobs registered before the failure — otherwise they leak
			// (the caller never receives the partial name list to clean up).
			await pluginJobsService.unregister(names);
			throw error;
		}
	},

	async enqueue(pluginId: string, name: string, data: unknown, options?: PluginEnqueueOptions): Promise<PluginJobHandle> {
		if (!isNonEmptyString(name)) {
			throw new DomainError("validation", `Plugin '${pluginId}' failed to enqueue job: 'name' must be a non-empty string.`, {
				code: "plugin.job_name_required",
			});
		}

		const normalizedOptions = normalizeEnqueueOptions(pluginId, options);
		const namespacedName = pluginJobsService.namespace(pluginId, name);
		const { operationId, result: queuedItem } = await enqueueWithOperation(
			{ type: namespacedName, reference: normalizedOptions?.reference ?? { type: "plugin", id: pluginId } },
			(opId) => workerService.addItem(namespacedName, data, { ...normalizedOptions, operationId: opId }),
			{
				operationId: normalizedOptions?.operationId,
				// A dedupe hit keeps the existing row (and its operation) — drop the
				// fresh operation instead of leaving an empty `pending` one behind.
				isAttached: attachedToOperation,
			},
		);

		return { id: queuedItem.id, name, operationId };
	},

	async enqueueMany(
		pluginId: string,
		name: string,
		items: PluginJobBatchItem[],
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

		const namespacedName = pluginJobsService.namespace(pluginId, name);
		const { operationId, result: queuedItems } = await enqueueWithOperation(
			{ type: namespacedName, reference: commonOptions?.reference ?? { type: "plugin", id: pluginId } },
			(opId) =>
				workerService.addItems(
					namespacedName,
					normalizedItems.map((item) => ({
						data: item.data,
						options: {
							...item.options,
							operationId: item.options?.operationId ?? opId,
						},
					})),
				),
			{
				operationId: commonOptions?.operationId,
				// Only drop the fresh operation when every item deduped onto others.
				isAttached: anyAttachedToOperation,
			},
		);

		// A dedupe hit returns the existing row (and its operation) appended after
		// the inserted rows, so index-based mapping would report the batch's
		// operation for an item that carried its own. Match deduped items by key
		// and keep the remaining inserts in input order.
		const operationIdsByDedupeKey = new Map<string, string | undefined>();
		const operationIdsWithoutDedupe: Array<string | undefined> = [];
		for (const item of items) {
			const effective = item.options?.operationId ?? operationId;
			if (item.options?.dedupeKey) operationIdsByDedupeKey.set(item.options.dedupeKey, effective);
			else operationIdsWithoutDedupe.push(effective);
		}

		let nextWithoutDedupe = 0;

		return queuedItems.map((item) => ({
			id: item.id,
			name,
			operationId: item.dedupeKey ? operationIdsByDedupeKey.get(item.dedupeKey) : operationIdsWithoutDedupe[nextWithoutDedupe++],
		}));
	},

	async unregister(names: readonly string[]): Promise<void> {
		for (const name of [...names].toReversed()) await workerService.unregisterWorker(name);
	},
};
