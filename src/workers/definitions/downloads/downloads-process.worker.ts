import { serverConfig } from "@/config/server/server.config";
import { throwIfAborted } from "@/utils/async/cancellation.utils";
import { errorCodeOf, withDomainError } from "@/utils/errors/domain.errors";
import { resolveRetryDefaults } from "@/workers/core/worker-registry.service";
import { defineWorkerEnqueue } from "@/workers/utils/worker-enqueue.utils";
import { createWorkerDefinition, type WorkerEnqueueOptions } from "@/workers/worker.types";
import { loadDownloadsService } from "./downloads-service.loader";

// ─── Worker Definition ────────────────────────────────────────────────────────

export const downloadsProcessWorker = createWorkerDefinition<{ downloadId: string }>(
	"downloads-process",
	() => serverConfig.workers.definitions.downloadsProcess,
	({ data, logger, signal, updateProgress, attempt }) =>
		withDomainError(
			`Download processing failed: ${data.downloadId}`,
			async () => {
				throwIfAborted(signal);
				const { downloadsService } = await loadDownloadsService();
				try {
					await downloadsService.process(data.downloadId, {
						updateProgress: async (percent) => {
							if (updateProgress) await updateProgress(percent);
						},
						signal,
					});
				} catch (error) {
					// The pool retries a few times; only the final failure sticks — a
					// transient spawn/IO error must not kill the download early, but an
					// exhausted retry budget must not leave the row `pending` forever
					// (it would pin the profile's only active-download slot).
					if (attempt >= resolveRetryDefaults(downloadsProcessWorker).attempts && !signal.aborted) {
						await downloadsService.markFailed(data.downloadId, errorCodeOf(error, "download.failed"));
					}

					throw error;
				}

				logger.info("Download processed", { downloadId: data.downloadId });
			},
			"downloads.processing_failed",
		),
);

// ─── Enqueue Function ─────────────────────────────────────────────────────────

const downloadsProcessEnqueue = defineWorkerEnqueue<{ downloadId: string }>(downloadsProcessWorker.id, (data) => ({
	dedupeKey: data.downloadId,
	reference: { type: "download", id: data.downloadId },
}));

export function enqueueDownloadsProcess(downloadId: string, options: WorkerEnqueueOptions = {}) {
	return downloadsProcessEnqueue.enqueue({ downloadId }, options);
}
