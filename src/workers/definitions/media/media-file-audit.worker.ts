import { serverConfig } from "@/config/server/server.config";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import type { EnqueueManyOptions } from "@/repositories/workers/worker-jobs/intake.repository";
import { workerSchedulesRepository } from "@/repositories/workers/worker-schedules.repository";
import { catalogChangedSinceAudit, type MediaAuditRunResult, runMediaFileAudit } from "@/services/media/media-files/media-file-audit.utils";
import { withDomainError } from "@/utils/errors/domain.errors";
import type { ApplicationContext } from "@/utils/safe-execute/task-context.types";
import { toApplicationContext } from "@/workers/utils/task-context.mapper";
import { defineWorkerEnqueue } from "@/workers/utils/worker-enqueue.utils";
import { createWorkerDefinition, type WorkerEnqueueOptions } from "@/workers/worker.types";

export interface MediaMatchAuditScanData {
	/** A manual/category run audits once more even when the catalog is unchanged. */
	force?: boolean;
}

export interface MediaFileAuditReportData {
	changedSinceSeconds?: number | null;
}

export interface MediaMatchAuditScanResult {
	requested: number;
	queued: number;
	skipped: boolean;
}

// ─── Worker Definitions ───────────────────────────────────────────────────────

/**
 * Full-catalog audit entry point. A scheduled run (weekly or a missed deadline
 * at startup) checks the catalog revision before queueing anything; it queues
 * one bounded report job, never one job per file.
 */
export const mediaMatchAuditScanWorker = createWorkerDefinition<MediaMatchAuditScanData, MediaMatchAuditScanResult>(
	"media-match-audit-all",
	() => serverConfig.workers.definitions.mediaMatchAuditScan,
	async (context) => await scanMediaMatchAuditTask({ force: context.data.force === true }, toApplicationContext(context)),
	[{ id: "media-audit-weekly", type: "weekly", dayOfWeek: 0, timeOfDay: "04:30" }],
);

/** The single bounded audit job: one set-based, paged pass over audit rows that fills the curation queue. */
export const mediaFileAuditReportWorker = createWorkerDefinition<MediaFileAuditReportData, MediaAuditRunResult>(
	"media-files-audit",
	() => serverConfig.workers.definitions.mediaFileAuditReport,
	async ({ data, signal, updateProgress }) => {
		signal.throwIfAborted();
		const totalFiles = (await mediaRepository.getCatalogAuditRevision()).fileCount;

		return await runMediaFileAudit({
			changedSinceSeconds: data.changedSinceSeconds ?? null,
			onPage: async (scanned) => {
				signal.throwIfAborted();
				await updateProgress(Math.min(99, Math.floor((scanned * 100) / Math.max(totalFiles, 1))));
			},
		});
	},
);

const mediaFileAuditReportEnqueue = defineWorkerEnqueue<MediaFileAuditReportData>(mediaFileAuditReportWorker.id, (data) => ({
	// An incremental pass is not equivalent to a full sweep: a manual request
	// must not fold into a narrow "since" job and skip the unchanged files.
	dedupeKey:
		data.changedSinceSeconds === null || data.changedSinceSeconds === undefined ? "media-files-audit:all" : "media-files-audit:incremental",
	reference: { type: "media-files", id: "all" },
}));

export function enqueueMediaFileAuditReport(
	options: WorkerEnqueueOptions = {},
	data: MediaFileAuditReportData = {},
	intakeOptions?: EnqueueManyOptions,
): ReturnType<typeof mediaFileAuditReportEnqueue.enqueue> {
	return mediaFileAuditReportEnqueue.enqueue(data, options, intakeOptions);
}

// ─── Task Functions ───────────────────────────────────────────────────────────

export function scanMediaMatchAuditTask(
	data: MediaMatchAuditScanData = {},
	context: ApplicationContext = {},
): Promise<MediaMatchAuditScanResult> {
	return withDomainError(
		"Media match audit scan failed",
		async () => {
			context.signal?.throwIfAborted();

			const schedule = await workerSchedulesRepository.getSchedule(mediaFileAuditReportWorker.id);
			// A failed or cancelled run stamps `last_completed_at` too. Only a
			// successful audit may suppress the next scan.
			const lastCompletedAt = schedule?.lastStatus === "completed" ? (schedule.lastCompletedAt ?? null) : null;
			if (!(data.force || (await catalogChangedSinceAudit(lastCompletedAt)))) {
				context.logger?.info("Media match audit skipped — catalog unchanged since the last completed audit");
				return { requested: 0, queued: 0, skipped: true };
			}

			// A forced run must re-audit the whole catalog, including when nothing
			// changed since the last audit — a narrow `since` would scan zero rows.
			let changedSinceSeconds: number | null = null;
			if (!data.force && lastCompletedAt) changedSinceSeconds = Math.floor(lastCompletedAt.getTime() / 1000);
			await enqueueMediaFileAuditReport({ operationId: context.operationId }, { changedSinceSeconds });

			return { requested: 1, queued: 1, skipped: false };
		},
		"media.audit_scan_failed",
	);
}
