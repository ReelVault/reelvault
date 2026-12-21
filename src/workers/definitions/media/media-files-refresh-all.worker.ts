import { serverConfig } from "@/config/server/server.config";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import type { EnqueueManyOptions } from "@/repositories/workers/worker-jobs/intake.repository";
import { withDomainError } from "@/utils/errors/domain.errors";
import type { ApplicationContext } from "@/utils/safe-execute/task-context.types";
import { type ScanAndEnqueueResult, scanAndEnqueueTask } from "@/workers/utils/scan-and-enqueue.service";
import { toApplicationContext } from "@/workers/utils/task-context.mapper";
import { defineWorkerEnqueue } from "@/workers/utils/worker-enqueue.utils";
import { createWorkerDefinition, type WorkerEnqueueOptions } from "@/workers/worker.types";

import { enqueueMediaFileRefreshBatch } from "./media-file-refresh-batch.service";

export interface MediaFilesRefreshAllTaskDependencies {
	scanAll(onPage: (rows: Array<{ id: string; metadataId: string }>) => Promise<void> | void): Promise<number>;
	enqueueBatch: typeof enqueueMediaFileRefreshBatch;
}

const defaultDependencies: MediaFilesRefreshAllTaskDependencies = {
	scanAll: (onPage) => mediaRepository.scanAllIdentities(onPage),
	enqueueBatch: enqueueMediaFileRefreshBatch,
};

// ─── Worker Definition ────────────────────────────────────────────────────────

export const mediaFilesRefreshAllWorker = createWorkerDefinition<Record<string, never>>(
	"media-files-refresh-all",
	() => serverConfig.workers.definitions.mediaFilesRefreshAll,
	async (context) => await refreshAllMediaFilesTask(toApplicationContext(context)),
);

// ─── Task Function ────────────────────────────────────────────────────────────

export function refreshAllMediaFilesTask(
	context: ApplicationContext,
	dependencies: MediaFilesRefreshAllTaskDependencies = defaultDependencies,
): Promise<ScanAndEnqueueResult> {
	return withDomainError(
		"All media file refreshes failed",
		async () =>
			await scanAndEnqueueTask<{ id: string; metadataId: string }, { id: string; metadataId: string }>({
				context,
				scanPages: (onPage) => dependencies.scanAll(onPage),
				toData: (item) => item,
				enqueueItem: async (item, options) => {
					await dependencies.enqueueBatch([item], options);
				},
				enqueueMany: (items, options) => dependencies.enqueueBatch(items, options),
				label: "All media file refreshes queued",
			}),
		"media.refresh_all_failed",
	);
}

// ─── Enqueue Function ─────────────────────────────────────────────────────────

const allMediaFilesRefreshEnqueue = defineWorkerEnqueue<Record<string, never>>(mediaFilesRefreshAllWorker.id, () => ({
	dedupeKey: "media-files-refresh-all",
	reference: { type: "media-files", id: "all" },
}));

export function enqueueAllMediaFilesRefresh(options: WorkerEnqueueOptions = {}, intakeOptions?: EnqueueManyOptions) {
	return allMediaFilesRefreshEnqueue.enqueue({}, options, intakeOptions);
}
