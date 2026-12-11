import type { WorkerItem } from "@/repositories/workers/worker-jobs/shared.types";
import {
	setWorkerRuntime,
	type WorkerRuntime,
	type WorkerRuntimePool,
	type WorkerRuntimeQueue,
	type WorkerRuntimeRegistry,
} from "@/workers/core/worker.runtime";
import { resolveRetryDefaults } from "@/workers/core/worker-registry.service";
import { workerService } from "@/workers/worker.service";

/** Empty lookup result for the mock queue, which never persists items. */
const MOCK_FIND_NOTHING: WorkerItem | undefined = undefined;

export function createMockWorkerItem(overrides: Partial<WorkerItem> = {}): WorkerItem {
	const retry = resolveRetryDefaults({});

	return {
		id: "job-1",
		workerId: "test-worker",
		operationId: null,
		dependsOnJobId: null,
		dedupeKey: null,
		referenceType: null,
		referenceId: null,
		data: "{}",
		status: "pending",
		progressPercent: null,
		priority: 0,
		attempts: 0,
		maxAttempts: retry.attempts,
		backoffType: retry.backoff.type,
		backoffDelayMs: retry.backoff.delayMs,
		leaseUntil: null,
		runnerId: null,
		claimToken: null,
		result: null,
		error: null,
		startedAt: null,
		runAt: new Date(),
		completedAt: null,
		createdAt: new Date(),
		updatedAt: new Date(),
		...overrides,
	};
}

/** Puts back the runtime the real `WorkerService` installed at import. Call it after a test has replaced the runtime. */
export function restoreWorkerRuntime(): void {
	setWorkerRuntime({ registry: workerService.registry, pool: workerService.pool, queue: workerService.queue });
}

export function createMockWorkerRuntime(
	overrides: { registry?: Partial<WorkerRuntimeRegistry>; pool?: Partial<WorkerRuntimePool>; queue?: Partial<WorkerRuntimeQueue> } = {},
): WorkerRuntime {
	return {
		registry: {
			get: () => {
				// intentionally empty
			},
			has: () => false,
			getAll: () => [],
			...overrides.registry,
		},
		pool: {
			get totalRunningCount() {
				return overrides.pool?.totalRunningCount ?? 0;
			},
			runningCountFor: overrides.pool?.runningCountFor ?? (() => 0),
			getActiveJobIds: overrides.pool?.getActiveJobIds ?? (() => []),
			cancel:
				overrides.pool?.cancel ??
				(() => {
					// intentionally empty
				}),
			cancelAllForWorker: overrides.pool?.cancelAllForWorker ?? (() => 0),
			start:
				overrides.pool?.start ??
				(() => {
					// intentionally empty
				}),
		},
		queue: {
			enqueue: overrides.queue?.enqueue ?? (() => Promise.resolve(createMockWorkerItem())),
			enqueueMany: overrides.queue?.enqueueMany ?? (() => Promise.resolve([])),
			findActive: overrides.queue?.findActive ?? (() => Promise.resolve(MOCK_FIND_NOTHING)),
			cancelAllPending: overrides.queue?.cancelAllPending ?? (() => Promise.resolve(0)),
		},
	};
}
