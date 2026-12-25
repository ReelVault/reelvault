import type {
	AddWorkerItemOptions,
	AdminWorkerJobsQuery,
	WorkerDefinition,
	WorkerJob as WorkerItemContract,
	WorkerQueueStats,
} from "@reelvault/sdk/common";

import type { ActiveWorkerItem, WorkerItem } from "@/repositories/workers/worker-jobs.types";
import type { EnqueueManyOptions } from "@/repositories/workers/worker-jobs/intake.repository";
import type { WorkerOperationRecord, WorkerOperationStatus } from "@/repositories/workers/worker-operation.types";
import { serverRescueService } from "@/system/server-rescue.service";
import { createLogger } from "@/utils/logging/logger.utils";
import { safeParseJson } from "@/utils/text/json.utils";

import { type WorkerOperationsService, workerOperationsService } from "./core/worker-operations.service";
import { WorkerPollingService } from "./core/worker-polling.service";
import { WorkerExecutionPoolService } from "./core/worker-pool.service";
import { WorkerQueueService } from "./core/worker-queue.service";
import { WorkerRegistryService } from "./core/worker-registry.service";
import { type WorkerSchedulerService, workerSchedulerService } from "./core/worker-scheduler.service";
import { WorkerWatchdogService } from "./core/worker-watchdog.service";
import { setWorkerRuntime } from "./core/worker.runtime";
import { clearPrimedForCancelledPending } from "./utils/metadata-refresh-cancel.utils";
import type { TerminalPurgeRequest } from "./utils/worker-purge.utils";
import { toJobContract } from "./utils/worker-stats.mapper";
import { clearWorkerClaimPacing, type WorkerOperationJobsQuery } from "./worker.types";

class WorkerService {
	readonly serviceName = "WorkerService";
	readonly logger = createLogger("WorkerService");

	readonly registry: WorkerRegistryService;
	readonly pool: WorkerExecutionPoolService;
	readonly queue: WorkerQueueService;
	readonly operations: WorkerOperationsService = workerOperationsService;
	readonly scheduler: WorkerSchedulerService = workerSchedulerService;
	readonly polling: WorkerPollingService;
	readonly watchdog: WorkerWatchdogService;

	private readonly runnerId = `server-${process.pid}-${Bun.randomUUIDv7()}`;
	private initialized = false;

	constructor() {
		// Init services
		this.registry = new WorkerRegistryService();
		this.pool = new WorkerExecutionPoolService();
		this.queue = new WorkerQueueService();
		this.polling = new WorkerPollingService();
		this.watchdog = new WorkerWatchdogService();

		// Hand the subsystems to the core services without them importing this
		// module back (that import cycle reads uninitialised bindings at module load).
		setWorkerRuntime({ registry: this.registry, pool: this.pool, queue: this.queue });

		this.pool.setRunnerId(this.runnerId);
		this.polling.setRunnerId(this.runnerId);
		this.watchdog.setRunnerId(this.runnerId);

		// Wire up events across subsystems
		this.pool.onSlotFreed(() => this.polling.triggerPoll());
		this.queue.onEnqueue(() => this.polling.triggerPoll());
		this.watchdog.registerPolling({
			getLastPollAt: () => this.polling.lastPollTimestamp,
			isPollInFlight: () => this.polling.isPollInFlight,
			onStallDetected: () => this.polling.triggerPoll(),
			onEscalated: () => this.polling.recoverFromStall(),
		});
	}

	/**
	 * Server rescue escalation: puts the running tasks of every non-protected worker back into the queue with
	 * attempts preserved. The work itself was healthy; the server just needs the capacity back. Protected workers
	 * (playback) keep running. Registered by index.ts.
	 */
	requeueBackgroundTasks(): void {
		for (const definition of this.registry.getAll()) {
			if (serverRescueService.isWorkerProtected(definition.id)) continue;

			this.pool.cancelAllForWorker(definition.id, { requeue: true });
		}
	}

	async initialize(workers?: WorkerDefinition[]): Promise<void> {
		if (this.initialized) return;

		if (workers) {
			for (const definition of workers) {
				this.registerWorker(definition);
			}
		}

		// awaits: sequential — recovered rows are pending again, so the one boot pacing pass must see them
		await this.watchdog.recoverOrphaned();
		await this.polling.applyBootClaimPacing();
		this.polling.start();
		this.watchdog.start();
		await this.scheduler.init();

		this.initialized = true;
		this.logger.info("Worker service initialized", { runnerId: this.runnerId, workers: this.registry.size });
	}

	async shutdown(): Promise<void> {
		if (!this.initialized) return;

		this.initialized = false;
		this.scheduler.dispose();
		// The first trigger pass runs after `listen`; drain it before the pool stops
		// and before the database closes.
		await this.scheduler.settle();
		this.watchdog.stop();
		// Await the poll in flight: a job claimed between `findPendingWorkerIds`
		// and `claimNextBatch` otherwise starts after `cancelAll()`/`drain()`.
		await this.polling.stop();
		this.pool.cancelAll();
		await this.pool.drain();

		this.logger.info("Worker service shut down");
	}

	registerWorker<TData = unknown, TResult = unknown>(definition: WorkerDefinition<TData, TResult>): void {
		this.registry.register(definition);
		if (this.initialized) this.polling.triggerPoll();
	}

	async unregisterWorker(workerId: string): Promise<boolean> {
		const removed = this.registry.unregister(workerId);
		// A re-registered id must not inherit the removed definition's pacing.
		clearWorkerClaimPacing(workerId);
		if (!removed) return false;

		// Polling skips unregistered worker ids, so queued tasks would linger forever
		// until the plugin re-enables — cancel in-flight and pending tasks explicitly.
		this.pool.cancelAllForWorker(workerId);
		// Await the pending-job cancellation: a plugin reload re-registers the same
		// worker id immediately, and a late detached cancel would kill its fresh jobs.
		try {
			await this.cancelAllPending(workerId);
		} catch (error) {
			this.logger.error("Failed to cancel pending jobs", error, { workerId });
		} finally {
			// The aborted running handler throws before claiming its primed batch.
			clearPrimedForCancelledPending(workerId);
		}

		return true;
	}

	getDefinitions(): WorkerDefinition[] {
		return this.registry.getAll();
	}

	addItem(workerId: string, data: unknown, options: AddWorkerItemOptions = {}, intakeOptions?: EnqueueManyOptions): Promise<WorkerItem> {
		return this.queue.enqueue(workerId, data, options, intakeOptions);
	}

	addItems(
		workerId: string,
		entries: Array<{ data: unknown; options?: AddWorkerItemOptions }>,
		intakeOptions?: EnqueueManyOptions,
	): Promise<WorkerItem[]> {
		return this.queue.enqueueMany(workerId, entries, {}, intakeOptions);
	}

	findActiveItem(workerId: string, dedupeKey: string): Promise<ActiveWorkerItem | undefined> {
		return this.queue.findActive(workerId, dedupeKey);
	}

	findActiveItems(workerId: string, dedupeKeys: readonly string[]): Promise<ActiveWorkerItem[]> {
		return this.queue.findActiveMany(workerId, dedupeKeys);
	}

	async getItem(id: string): Promise<WorkerItemContract | undefined> {
		const item = await this.queue.getJob(id);

		return item ? toJobContract(item) : undefined;
	}

	/** Re-enqueues a failed item as a standalone task with its stored payload; the failed row stays in history. */
	async retryItem(id: string): Promise<WorkerItemContract | undefined> {
		const item = await this.queue.getJob(id);
		if (!item) return undefined;

		const payload: unknown = safeParseJson(item.data) ?? item.data;
		const retried = await this.queue.enqueue(item.workerId, payload, {
			dedupeKey: item.dedupeKey ?? undefined,
			reference: item.referenceType && item.referenceId ? { type: item.referenceType, id: item.referenceId } : undefined,
			priority: item.priority,
		});

		return toJobContract(retried);
	}

	async listItems(
		options: Pick<AdminWorkerJobsQuery, "q" | "workerId" | "status" | "createdFrom" | "createdTo" | "sortBy" | "sortOrder"> & {
			limit: number;
			offset: number;
		},
	): Promise<{ items: WorkerItemContract[]; total: number }> {
		const { items, total } = await this.queue.listJobs(options);

		return { items: items.map((i) => toJobContract(i)), total };
	}

	async cancelItem(id: string): Promise<boolean> {
		const item = await this.queue.getJob(id);
		if (!item) return false;

		if (item.status === "running") {
			this.pool.cancel(id);
		}

		return this.queue.cancelJob(id, item);
	}

	cancelAllPending(workerId?: string): Promise<number> {
		return this.queue.cancelAllPending(workerId);
	}

	/**
	 * Cancels and awaits in-flight executions for the given workers, then settles
	 * their pending jobs. Used before a plugin's stored data is deleted so a
	 * straggling handler cannot write against it. Cancelling here makes the call
	 * self-contained: callers no longer have to unregister the workers first.
	 */
	async drainWorkers(workerIds: readonly string[], timeoutMs: number): Promise<void> {
		if (workerIds.length === 0) return;

		for (const workerId of workerIds) this.pool.cancelAllForWorker(workerId);
		// awaits: sequential — the pool drains before the pending jobs of its workers are cancelled
		await this.pool.drain(timeoutMs, workerIds);
		await Promise.all(
			workerIds.map((workerId) =>
				this.cancelAllPending(workerId).catch(() => {
					// Best-effort: an already-removed worker has nothing to cancel.
					return 0;
				}),
			),
		);
	}

	async purgeHistory(options: TerminalPurgeRequest = {}): Promise<{ deletedJobsCount: number; deletedOperationsCount: number }> {
		// Operations and standalone jobs purge independently (no FK between the
		// tables), so both DELETE scans can run concurrently.
		const [opResult, standaloneJobsDeleted] = await Promise.all([this.operations.purgeHistory(options), this.queue.purgeHistory(options)]);

		return {
			deletedJobsCount: opResult.deletedJobsCount + standaloneJobsDeleted,
			deletedOperationsCount: opResult.deletedOperationsCount,
		};
	}

	createOperation(input: { type: string; reference?: { type: string; id: string }; error?: string }): Promise<WorkerOperationRecord> {
		return this.operations.create(input);
	}

	getOperation(id: string) {
		return this.operations.getById(id);
	}

	async removeOperation(id: string): Promise<void> {
		await this.operations.remove(id);
	}

	listOperations(
		options: { status?: WorkerOperationStatus | "active" | undefined; page?: number | undefined; limit?: number | undefined } = {},
	) {
		return this.operations.list(options);
	}

	getOperationItems(id: string, options: WorkerOperationJobsQuery = {}) {
		return this.operations.getOperationJobs(id, options);
	}

	cancelOperation(id: string): Promise<boolean> {
		return this.operations.cancel(id);
	}

	cancelAllOperations(): Promise<number> {
		return this.operations.cancelAll();
	}

	resumeOperation(id: string): Promise<{ resumed: number }> {
		return this.operations.resume(id);
	}

	async getStats(): Promise<WorkerQueueStats[]> {
		const summaries = await this.scheduler.listWorkerSummaries();

		return summaries.map((s) => s.stats);
	}
}

export const workerService = new WorkerService();
