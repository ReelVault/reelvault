import type { AddWorkerItemOptions, AdminWorkerJobsQuery, WorkerDefinition } from "@reelvault/sdk/common";
import { workerJobRepository } from "@/repositories/workers/worker-jobs/worker-jobs.repository";
import type { ActiveWorkerItem, EnqueueWorkerItemInput, WorkerItem } from "@/repositories/workers/worker-jobs.types";
import { DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import {
	clearPrimedForCancelledPending,
	unprimeCancelledMetadataRefresh,
	unprimeCancelledMetadataRefreshes,
} from "@/workers/utils/metadata-refresh-cancel.utils";
import { type TerminalPurgeRequest, terminalPurgeFilter } from "@/workers/utils/worker-purge.utils";
import { getWorkerRuntime } from "./worker.runtime";
import { anyAttachedToOperation, attachedToOperation, enqueueWithOperation } from "./worker-operation.service";
import { resolveRetryDefaults } from "./worker-registry.service";

export class WorkerQueueService {
	readonly serviceName = "WorkerQueueService";
	readonly logger = createLogger("WorkerQueueService");

	private onEnqueueCallback?: (() => void) | undefined;

	onEnqueue(callback: () => void): void {
		this.onEnqueueCallback = callback;
	}

	async enqueue(workerId: string, data: unknown, options: AddWorkerItemOptions = {}): Promise<WorkerItem> {
		const definition = getWorkerRuntime().registry.get(workerId);
		if (!definition) throw new DomainError("not_found", `Worker "${workerId}" is not registered`, { code: "worker.not_found" });

		const { result } = await enqueueWithOperation(
			{ type: workerId, reference: { type: "worker", id: workerId } },
			(operationId) =>
				workerJobRepository.enqueue(
					this.buildWorkerItemInput(workerId, data, { ...options, operationId }, definition),
					// No caller-supplied operation: the helper just created this one,
					// so the intake transaction need not re-select it. A supplied id
					// keeps the full existence/cancellation validation.
					options.operationId === undefined ? { knownOperationIds: [operationId] } : undefined,
				),
			{
				operationId: options.operationId,
				// A dedupe hit returns the *existing* row with its own operation.
				isAttached: attachedToOperation,
			},
		);

		this.onEnqueueCallback?.();

		return result;
	}

	async enqueueMany(
		workerId: string,
		entries: Array<{ id?: string; data: unknown; options?: AddWorkerItemOptions }>,
		enqueueOptions: { countOperationTotals?: boolean } = {},
	): Promise<WorkerItem[]> {
		if (entries.length === 0) return [];

		const definition = getWorkerRuntime().registry.get(workerId);
		if (!definition) throw new DomainError("not_found", `Worker "${workerId}" is not registered`, { code: "worker.not_found" });

		const buildInputs = (operationId?: string) =>
			entries.map(({ id, data, options = {} }) =>
				this.buildWorkerItemInput(workerId, data, { ...options, operationId: options.operationId ?? operationId }, definition, id),
			);

		let items: WorkerItem[];
		if (entries.some((entry) => !entry.options?.operationId)) {
			({ result: items } = await enqueueWithOperation(
				{ type: workerId, reference: { type: "worker", id: workerId } },
				// The shared operation was just created by the helper; entries that
				// carry their own operation id are still validated inside the intake.
				(operationId) => workerJobRepository.enqueueMany(buildInputs(operationId), { ...enqueueOptions, knownOperationIds: [operationId] }),
				// Every entry losing the dedupe race leaves the shared operation with no items.
				{ isAttached: anyAttachedToOperation },
			));
		} else {
			items = await workerJobRepository.enqueueMany(buildInputs(), enqueueOptions);
		}

		this.onEnqueueCallback?.();

		return items;
	}

	findActive(workerId: string, dedupeKey: string): Promise<ActiveWorkerItem | undefined> {
		return workerJobRepository.findActiveByDedupeKey(workerId, dedupeKey);
	}

	findActiveMany(workerId: string, dedupeKeys: readonly string[]): Promise<ActiveWorkerItem[]> {
		return workerJobRepository.findActiveByWorkerAndDedupeKeys(workerId, dedupeKeys);
	}

	getJob(id: string): Promise<WorkerItem | undefined> {
		return workerJobRepository.findItem(id);
	}

	listJobs(
		options: Pick<AdminWorkerJobsQuery, "q" | "workerId" | "status" | "createdFrom" | "createdTo" | "sortBy" | "sortOrder"> & {
			limit: number;
			offset: number;
		},
	) {
		return workerJobRepository.listItems(options);
	}

	/**
	 * Cancels one job by id. A caller that already read the row passes it as
	 * `knownItem` so the cancel reads it once; the repository's guarded
	 * updates stay authoritative if the status moved on since that read.
	 */
	async cancelJob(id: string, knownItem?: WorkerItem): Promise<boolean> {
		const item = knownItem ?? (await workerJobRepository.findItem(id));
		if (!item) return false;

		if (item.status === "pending") {
			const res = await workerJobRepository.cancelPending(id, unprimeCancelledMetadataRefreshes);
			if (res) this.onEnqueueCallback?.();

			return res;
		}

		if (item.status === "running") {
			const res = await workerJobRepository.cancelRunning(id);
			if (res) unprimeCancelledMetadataRefresh(item);

			return res;
		}

		return false;
	}

	async cancelAllPending(workerId?: string): Promise<number> {
		const count = await workerJobRepository.cancelAllPending(workerId, unprimeCancelledMetadataRefreshes);
		// A cancelled worker can also have a parked batch primed behind a running
		// job that never reaches `request`, so clear even when no pending row moved.
		clearPrimedForCancelledPending(workerId);
		if (count > 0) this.onEnqueueCallback?.();

		return count;
	}

	/** With `dryRun` nothing is deleted: the result counts the standalone jobs a purge would remove. */
	purgeHistory(options: TerminalPurgeRequest = {}): Promise<number> {
		const filter = terminalPurgeFilter(options);

		return options.dryRun ? workerJobRepository.countTerminalJobs(filter) : workerJobRepository.purgeTerminalJobs(filter);
	}

	private buildWorkerItemInput(
		workerId: string,
		data: unknown,
		options: AddWorkerItemOptions,
		definition: WorkerDefinition,
		id?: string,
	): EnqueueWorkerItemInput {
		const retry = resolveRetryDefaults(definition);
		const backoff = options.backoff ?? retry.backoff;

		return {
			id: id ?? Bun.randomUUIDv7(),
			workerId,
			operationId: options.operationId,
			dependsOnJobId: options.dependsOnJobId ?? options.dependsOnTaskIds?.[0],
			dependsOnTaskIds: options.dependsOnTaskIds,
			data: JSON.stringify(data ?? null),
			dedupeKey: options.dedupeKey,
			referenceType: options.reference?.type,
			referenceId: options.reference?.id,
			priority: options.priority ?? definition.defaultPriority ?? 0,
			maxAttempts: Math.max(1, options.attempts ?? retry.attempts),
			backoffType: backoff.type,
			backoffDelayMs: Math.max(0, backoff.delayMs),
			runAt: new Date(Date.now() + Math.max(0, options.delayMs ?? 0)),
		};
	}
}
