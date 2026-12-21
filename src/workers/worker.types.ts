import type { AddWorkerItemOptions, TaskTrigger, WorkerCategory, WorkerDefinition, WorkerHandlerContext } from "@reelvault/sdk";

import type { BackoffConfig } from "@/config/server/workers.config";

export type WorkerEnqueueOptions = Pick<AddWorkerItemOptions, "operationId" | "dependsOnTaskIds" | "dependsOnJobId" | "priority">;

/** Filters accepted by the operation-job listings exposed through the worker service. */
export interface WorkerOperationJobsQuery {
	status?: "pending" | "running" | "completed" | "failed" | "cancelled" | undefined;
	q?: string | undefined;
	page?: number | undefined;
	limit?: number | undefined;
}

export function createWorkerDefinition<TData, TResult = unknown>(
	id: string,
	getConfig: () => {
		name?: string | undefined;
		description?: string | undefined;
		category?: WorkerCategory | undefined;
		concurrency?: number | undefined;
		timeoutMs?: number | undefined;
		attempts?: number | undefined;
		backoff?: BackoffConfig | undefined;
		removeOnComplete?: number | boolean | undefined;
		removeOnFail?: number | boolean | undefined;
	},
	handler: (context: WorkerHandlerContext<TData>) => Promise<TResult>,
	defaultTriggers?: TaskTrigger[],
): WorkerDefinition<TData, TResult> {
	return {
		id,
		get name() {
			return getConfig().name ?? id;
		},
		get description() {
			return getConfig().description;
		},
		get category() {
			return getConfig().category ?? "application";
		},
		get concurrency() {
			return getConfig().concurrency;
		},
		get timeoutMs() {
			return getConfig().timeoutMs;
		},
		get attempts() {
			return getConfig().attempts;
		},
		get backoff() {
			return getConfig().backoff;
		},
		get removeOnComplete() {
			return getConfig().removeOnComplete;
		},
		get removeOnFail() {
			return getConfig().removeOnFail;
		},
		defaultTriggers,
		handler,
	};
}

/**
 * In-memory pacing a serial worker declares with its definition (trickplay's
 * per-file cooldown). The claim path skips the worker while `pausedUntilMs` is
 * in the future, so pacing costs one compare per claim instead of a rewrite of
 * the whole pending backlog after every finished job.
 */
export interface WorkerClaimPacing {
	/** Milliseconds between two starts of the worker; 0 disables pacing. */
	cooldownMs: () => number;
	/** Earliest time the next job may be claimed; armed when a job finishes and once at boot. */
	pausedUntilMs: number;
}

const claimPacingByWorkerId = new Map<string, WorkerClaimPacing>();

/**
 * Declares the claim pacing of a definition without widening the SDK contract.
 * Keyed by worker id because the registry hands out a normalized copy of every
 * definition (`normalizeDefinition`), not the object it was registered with.
 */
export function withClaimPacing<TDefinition extends WorkerDefinition>(definition: TDefinition, pacing: WorkerClaimPacing): TDefinition {
	claimPacingByWorkerId.set(definition.id, pacing);

	return definition;
}

/** The pacing declared with a definition; undefined for every plain worker. */
export function getWorkerClaimPacing(definition: WorkerDefinition): WorkerClaimPacing | undefined {
	return claimPacingByWorkerId.get(definition.id);
}

/**
 * Returned by a handler that already put its own job back in the queue (a
 * deferred retry): the pool must then write no terminal outcome. The guarded
 * update would be lost anyway, but the pool would also announce a completion
 * that never happened and log a false claim race.
 */
export const WORKER_DEFERRED = Symbol("worker-deferred");

export function isWorkerDeferred(result: unknown): result is typeof WORKER_DEFERRED {
	return result === WORKER_DEFERRED;
}

/** Drops a worker's pacing when its definition is unregistered, so a re-registered id starts unpaced. */
export function clearWorkerClaimPacing(workerId: string): void {
	claimPacingByWorkerId.delete(workerId);
}
