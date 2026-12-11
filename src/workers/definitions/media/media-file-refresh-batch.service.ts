import type { WorkerItem } from "@/repositories/workers/worker-jobs/shared.types";
import { chunk } from "@/utils/array/array.utils";
import type { TaskSchedulingOptions } from "@/utils/safe-execute/task-context.types";
import { metadataRefreshWorker } from "@/workers/definitions/metadata/metadata-refresh.worker";
import { assertOperationCompatibility } from "@/workers/utils/operation-compat.guard";
import { ENQUEUE_BATCH_SIZE } from "@/workers/worker.constants";
import { workerService } from "@/workers/worker.service";
import { mediaFileTechnicalRefreshWorker } from "./media-file-technical-refresh.worker";

export interface MediaFileRefreshTarget {
	id: string;
	metadataId: string;
}

/**
 * Enqueues technical + metadata refreshes for many media files in batched
 * INSERTs instead of two INSERTs per file. Deduplication and the
 * "active task must belong to the same operation" rule match the single-file
 * refresh operation.
 */
export async function enqueueMediaFileRefreshBatch(
	targets: readonly MediaFileRefreshTarget[],
	options: TaskSchedulingOptions = {},
): Promise<void> {
	if (targets.length === 0) return;

	// Validate operation compatibility BEFORE inserting anything: a conflicting
	// active task would otherwise surface only after earlier chunks were inserted,
	// leaving a partial enqueue behind.
	if (options.operationId) {
		const existingTechnical = await workerService.findActiveItems(
			mediaFileTechnicalRefreshWorker.id,
			targets.map(({ id }) => id),
		);
		assertOperationCompatibility(existingTechnical, options.operationId, "technical media refresh");
		const existingMetadata = await workerService.findActiveItems(
			metadataRefreshWorker.id,
			targets.map(({ metadataId }) => metadataId),
		);
		assertOperationCompatibility(existingMetadata, options.operationId, "metadata refresh");
	}

	// Phase 1: technical refreshes, deduplicated per media file.
	const technicalItems: WorkerItem[] = [];
	for (const targetChunk of chunk(targets, ENQUEUE_BATCH_SIZE)) {
		technicalItems.push(
			...(await workerService.addItems(
				mediaFileTechnicalRefreshWorker.id,
				targetChunk.map(({ id }) => ({
					data: { mediaFileId: id },
					options: { ...options, dedupeKey: id, reference: { type: "media-file", id } },
				})),
			)),
		);
	}

	assertOperationCompatibility(technicalItems, options.operationId, "technical media refresh");

	const technicalIdByMediaFileId = new Map<string, string>();
	for (const item of technicalItems) {
		if (item.referenceId) technicalIdByMediaFileId.set(item.referenceId, item.id);
	}

	// Phase 2: metadata refreshes chained onto their technical task.
	for (const targetChunk of chunk(targets, ENQUEUE_BATCH_SIZE)) {
		const metadataItems = await workerService.addItems(
			metadataRefreshWorker.id,
			targetChunk.map(({ id, metadataId }) => ({
				data: { metadataId },
				options: {
					...options,
					dedupeKey: metadataId,
					reference: { type: "metadata", id: metadataId },
					dependsOnJobId: technicalIdByMediaFileId.get(id),
				},
			})),
		);
		assertOperationCompatibility(metadataItems, options.operationId, "metadata refresh");
	}
}
