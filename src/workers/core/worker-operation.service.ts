import { realtimeService } from "@/modules/realtime/realtime.service";
import { workerJobRepository } from "@/repositories/workers/worker-jobs/worker-jobs.repository";
import { workerOperationRepository } from "@/repositories/workers/worker-operation/worker-operation.repository";
import type { WorkerOperationRecord } from "@/repositories/workers/worker-operation.types";
import { unprimeCancelledMetadataRefresh } from "@/workers/utils/metadata-refresh-cancel.utils";
import { workerOperationsService } from "./worker-operations.service";

interface WorkerOperationInput {
	type: string;
	reference?: { type: string; id: string };
}

interface EnqueueWithOperationOptions<T> {
	/** Attach to an existing operation instead of creating (and owning) a new one. */
	operationId?: string | undefined;
	/**
	 * Reports whether the enqueue result attached to the operation. Only checked
	 * for operations this helper created: a dedupe hit returns the pre-existing
	 * row with its own operation, and the fresh one would linger `pending` with
	 * zero items forever.
	 */
	isAttached?: ((result: T, operationId: string) => boolean) | undefined;
}

/** Best-effort operation removal — cleanup failures never mask the original error. */
async function removeOperationBestEffort(operationId: string): Promise<void> {
	await workerOperationsService.remove(operationId).catch(() => {
		// intentionally empty
	});
}

/**
 * Rolls a failed enqueue back: cancels pending jobs, then either removes the
 * operation or rebuilds its counters from the rows that survived. Both steps
 * are best-effort so cleanup never masks the original error.
 *
 * awaits: sequential — pending jobs must be cancelled before the operation is
 * repaired, or a poller can still claim a job whose operation is already gone.
 */
export async function rollbackOperation(operationId: string, options: { reconcile?: boolean } = {}): Promise<void> {
	// awaits: sequential — pending jobs are read before the cancel flips them so their primed batches can be dropped
	const pendingItems = await workerJobRepository.findPendingByOperation(operationId).catch(() => []);
	await workerJobRepository.cancelPendingByOperation(operationId).catch(() => {
		// intentionally empty
	});
	for (const item of pendingItems) unprimeCancelledMetadataRefresh(item);

	if (options.reconcile) {
		await workerOperationRepository.reconcileFromJobs(operationId).catch(() => {
			// intentionally empty
		});

		return;
	}

	await removeOperationBestEffort(operationId);
}

/**
 * Whether an enqueued item belongs to the operation it was enqueued for. The
 * enqueue helper drops a fresh operation whose job deduped onto another one.
 */
export function attachedToOperation(result: { operationId?: string | null | undefined }, operationId: string): boolean {
	return result.operationId === operationId;
}

/** The batch form of {@link attachedToOperation}. */
export function anyAttachedToOperation(results: ReadonlyArray<{ operationId?: string | null | undefined }>, operationId: string): boolean {
	return results.some((item) => attachedToOperation(item, operationId));
}

/**
 * Creates a worker operation when the caller does not supply one, runs the
 * enqueue with the effective operation id, and best-effort removes a freshly
 * created operation that ended up orphaned — either the enqueue failed (after
 * cancelling any jobs it managed to insert) or the result deduped onto an
 * existing row, so nothing references the new operation.
 *
 * Lives next to `worker-runtime` (not on `worker.service`) so the queue and
 * scheduler services can use it without importing `worker.service` back — that
 * runtime cycle reads uninitialised bindings at module load (see worker-runtime.ts).
 */
export async function enqueueWithOperation<T>(
	input: WorkerOperationInput,
	enqueue: (operationId: string) => Promise<T>,
	options: EnqueueWithOperationOptions<T> = {},
): Promise<{ operationId: string; result: T }> {
	const created = options.operationId === undefined;
	let createdOperation: WorkerOperationRecord | undefined;
	let operationId: string;
	if (options.operationId === undefined) {
		createdOperation = await workerOperationsService.create(input);
		operationId = createdOperation.id;
	} else {
		operationId = options.operationId;
	}

	try {
		const result = await enqueue(operationId);

		let orphaned = false;
		if (created && options.isAttached && !options.isAttached(result, operationId)) {
			await removeOperationBestEffort(operationId);
			orphaned = true;
		}

		// The row (and its jobs) are committed, so an admin refetching on this frame finds them.
		if (createdOperation && !orphaned) {
			realtimeService.broadcastToAdmins("worker:operation:created", {
				operationId: createdOperation.id,
				type: createdOperation.type,
				status: createdOperation.status,
			});
		}

		return { operationId, result };
	} catch (error) {
		// A batch enqueue that failed midway may have inserted jobs referencing
		// the operation we are about to remove — rollback cancels them first so
		// nothing is orphaned (pending forever against a missing operation).
		if (created) await rollbackOperation(operationId);

		throw error;
	}
}
