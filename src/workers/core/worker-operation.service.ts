import { realtimeService } from "@/modules/realtime/realtime.service";
import type { EnqueueManyOptions } from "@/repositories/workers/worker-jobs/intake.repository";
import { workerJobRepository } from "@/repositories/workers/worker-jobs/worker-jobs.repository";
import { workerOperationRepository } from "@/repositories/workers/worker-operation/worker-operation.repository";
import { unprimeCancelledMetadataRefreshes } from "@/workers/utils/metadata-refresh-cancel.utils";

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
	await workerJobRepository.cancelPendingByOperation(operationId, unprimeCancelledMetadataRefreshes).catch(() => {
		// intentionally empty
	});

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
 * created operation that ended up orphaned — the enqueue failed (after
 * cancelling any jobs it managed to insert) or the result deduped onto an
 * existing row, so nothing references the new operation.
 *
 * The fresh operation is not inserted up front: the enqueue callback receives
 * `EnqueueManyOptions` carrying the row spec, and the first intake transaction
 * inserts it together with the jobs it owns. Otherwise every enqueue paid an
 * extra autocommit commit before its job transaction; a dedupe hit still
 * removes the row, but now with one delete instead of an insert plus a delete.
 *
 * Lives next to `worker-runtime` (not on `worker.service`) so the queue and
 * scheduler services can use it without importing `worker.service` back — that
 * runtime cycle reads uninitialised bindings at module load (see worker-runtime.ts).
 */
export async function enqueueWithOperation<T>(
	input: WorkerOperationInput,
	enqueue: (operationId: string, enqueueOptions: EnqueueManyOptions) => Promise<T>,
	options: EnqueueWithOperationOptions<T> = {},
): Promise<{ operationId: string; result: T }> {
	const created = options.operationId === undefined;
	const operationId = options.operationId ?? Bun.randomUUIDv7();
	const enqueueOptions: EnqueueManyOptions = created
		? {
				knownOperationIds: [operationId],
				createOperation: {
					id: operationId,
					type: input.type,
					referenceType: input.reference?.type,
					referenceId: input.reference?.id,
				},
			}
		: {};

	try {
		const result = await enqueue(operationId, enqueueOptions);

		let orphaned = false;
		if (created && options.isAttached && !options.isAttached(result, operationId)) {
			await removeOperationBestEffort(operationId);
			orphaned = true;
		}

		// The row (and its jobs) are committed, so an admin refetching on this frame finds them.
		if (created && !orphaned) {
			realtimeService.broadcastToAdmins("worker:operation:created", {
				operationId,
				type: input.type,
				status: "pending",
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
