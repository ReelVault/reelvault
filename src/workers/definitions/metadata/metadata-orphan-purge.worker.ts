import { MINUTE } from "@/config/server/server.constants";
import { deleteOrphans } from "@/services/catalog/metadata/records/remove.service";
import { defineWorkerEnqueue } from "@/workers/utils/worker-enqueue.utils";
import { createWorkerDefinition } from "@/workers/worker.types";

export const METADATA_ORPHAN_PURGE_WORKER_ID = "metadata-orphans-purge";

export interface MetadataOrphanPurgeData {
	actorUserId?: string | undefined;
	requestId?: string | undefined;
}

/**
 * One job owns the full orphan sweep. The service pages the deletes, reports each
 * page to the operation and stops at the next page when the operation is cancelled.
 */
export const metadataOrphanPurgeWorker = createWorkerDefinition<MetadataOrphanPurgeData>(
	METADATA_ORPHAN_PURGE_WORKER_ID,
	() => ({ category: "application", attempts: 3, timeoutMs: 30 * MINUTE }),
	async ({ data, signal, updateProgress }) => {
		signal.throwIfAborted();

		// awaits: sequential — the final 100% must be reported only after the sweep commits its last page.
		const result = await deleteOrphans(
			{ actorUserId: data.actorUserId, requestId: data.requestId },
			{
				signal,
				onProgress: async (processed, total) => {
					await updateProgress?.(Math.min(99, Math.floor((processed * 100) / Math.max(total, 1))));
				},
			},
		);
		await updateProgress?.(100);

		return result;
	},
);

const orphanPurgeEnqueue = defineWorkerEnqueue<MetadataOrphanPurgeData>(metadataOrphanPurgeWorker.id, () => ({
	dedupeKey: METADATA_ORPHAN_PURGE_WORKER_ID,
	reference: { type: "metadata-orphans", id: "all" },
}));

export const enqueueMetadataOrphanPurge = orphanPurgeEnqueue.enqueue;
