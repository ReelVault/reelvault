import type { MediaFileAuditResponse } from "@reelvault/sdk/common";
import { serverConfig } from "@/config/server/server.config";
import { mediaRepository } from "@/repositories/media-files.repository";
import { workerSchedulesRepository } from "@/repositories/worker-schedules.repository";
import { buildMediaFileAuditReport, catalogChangedSinceAudit, isAuditSuspect } from "@/services/media/media-files/media-file-audit.utils";
import { DomainError, withDomainError } from "@/utils/domain.errors";
import type { ApplicationContext } from "@/utils/task-context.types";
import { toApplicationContext } from "@/workers/utils/task-context.mapper";
import { defineWorkerEnqueue } from "@/workers/utils/worker-enqueue.utils";
import { createWorkerDefinition, type WorkerEnqueueOptions } from "@/workers/worker.types";

export interface MediaFileAuditData {
	mediaFileId: string;
}

export interface MediaFileAuditResult {
	mediaFileId: string;
	suspect: boolean;
}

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

export const mediaFileAuditWorker = createWorkerDefinition<MediaFileAuditData>(
	"media-match-audit",
	() => serverConfig.workers.definitions.mediaMatchAudit,
	async (context) => await auditMediaFileTask({ mediaFileId: context.data.mediaFileId }, toApplicationContext(context)),
);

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

/** The single bounded report job: one set-based, paged pass over audit rows. */
export const mediaFileAuditReportWorker = createWorkerDefinition<MediaFileAuditReportData, MediaFileAuditResponse>(
	"media-files-audit",
	() => serverConfig.workers.definitions.mediaFileAuditReport,
	async ({ data, signal, updateProgress }) => {
		signal.throwIfAborted();
		const totalFiles = (await mediaRepository.getCatalogAuditRevision()).fileCount;

		return await buildMediaFileAuditReport({
			changedSinceSeconds: data.changedSinceSeconds ?? null,
			onPage: async (scanned) => {
				signal.throwIfAborted();
				await updateProgress?.(Math.min(99, Math.floor((scanned * 100) / Math.max(totalFiles, 1))));
			},
		});
	},
);

const mediaFileAuditReportEnqueue = defineWorkerEnqueue<MediaFileAuditReportData>(mediaFileAuditReportWorker.id, (data) => ({
	// An incremental pass is not equivalent to a full sweep: a manual request
	// must not fold into a narrow "since" job and receive a partial report.
	dedupeKey:
		data.changedSinceSeconds === null || data.changedSinceSeconds === undefined ? "media-files-audit:all" : "media-files-audit:incremental",
	reference: { type: "media-files", id: "all" },
}));

export function enqueueMediaFileAuditReport(
	options: WorkerEnqueueOptions = {},
	data: MediaFileAuditReportData = {},
): ReturnType<typeof mediaFileAuditReportEnqueue.enqueue> {
	return mediaFileAuditReportEnqueue.enqueue(data, options);
}

// ─── Task Functions ───────────────────────────────────────────────────────────

export function auditMediaFileTask(data: MediaFileAuditData, context: ApplicationContext = {}): Promise<MediaFileAuditResult> {
	return withDomainError(
		`Media file audit failed: ${data.mediaFileId}`,
		async () => {
			context.signal?.throwIfAborted();
			if (!data.mediaFileId)
				throw new DomainError("internal", "Media file audit task requires a mediaFileId", { code: "workers.media_file_audit_id_missing" });

			const suspect = await isAuditSuspect(data.mediaFileId);

			return { mediaFileId: data.mediaFileId, suspect };
		},
		"media.audit_failed",
	);
}

// ─── Enqueue Functions ────────────────────────────────────────────────────────

const mediaFileAuditEnqueue = defineWorkerEnqueue<MediaFileAuditData>(mediaFileAuditWorker.id, (data) => ({
	dedupeKey: `media-match-audit:${data.mediaFileId}`,
	reference: { type: "media-file", id: data.mediaFileId },
}));

/** Targeted, single-file audit path — kept for per-file jobs and manual rechecks. */
export const enqueueMediaFileAudit = mediaFileAuditEnqueue.enqueue;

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
