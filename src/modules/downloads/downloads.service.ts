import type { AdminDownloadJobsQuery, BulkItemResult, BulkResult, Permission } from "@reelvault/sdk/common";

import { serverConfig } from "@/config/server/server.config";
import { createPageResponse, resolvePageParams } from "@/integrations/drizzle-orm/query/pagination.utils";
import { applyFields, parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { seasonsRepository } from "@/repositories/catalog/seasons.repository";
import { type DownloadRow, type DownloadSourcePath, downloadsRepository } from "@/repositories/downloads/downloads.repository";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { unitOfWorkRepository } from "@/repositories/shared/unit-of-work.repository";
import { loadDownloadsEnabledForPath } from "@/services/policies/library-policy.service";
import { toMap } from "@/utils/array/array.utils";
import { CancellationError, linkSignals, throwIfAborted } from "@/utils/async/cancellation.utils";
import { detach } from "@/utils/async/promise.utils";
import { assertFound, assertProfileId, bulkErrorCodeOf, DomainError, errorMessage } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";
import { assertDateRange } from "@/utils/time/time.utils";
import { enqueueDownloadsProcess } from "@/workers/definitions/downloads/downloads-process.worker";

import {
	deleteDownloadFile,
	deleteDownloadsForProfiles,
	insertSharedCompletedDownload,
	loadSharedDownloadInputs,
	resolveDownloadFile,
} from "./download-files.utils";
import { assertDownloadsEnabledForFilePath, assertDownloadsEnabledForPaths, type PrepareDownloadOptions } from "./download-policy";
import { DEFAULT_DOWNLOAD_QUALITY } from "./download-quality.utils";
import { runBeforeDownloadQueue } from "./download-queue.hooks";
import { collectSeasonFiles } from "./download-season.utils";
import { type DownloadDisplayFields, type DownloadJobView, toDownloadView } from "./download-view.mapper";
import {
	assertDownloadDiskSpace,
	cancelIfDownloadAccessRevoked,
	discardStaleDownloadOutput,
	type DownloadRunContext,
	type DownloadRunOptions,
	emitDownloadUpdated,
	failMissingSource,
	findDownloadSource,
	getStorageQuota,
	loadPendingDownload,
	runClaimedDownload,
} from "./download.runner";
import { runBulkDownloadAction } from "./downloads-bulk.service";
import {
	type DownloadsListPage,
	type DownloadsListQuery,
	getProfileJobView,
	listDownloadsForProfile,
} from "./downloads-profile-reads.service";
import { type OrphanArtifactsReport, removeOrphanArtifacts, reportOrphanArtifacts } from "./orphan-artifacts.service";
import type { SmartDownloadPlan } from "./smart-downloads.planner";
import { planSmartDownloadsForProfile, queueSmartDownloadsForProfile, type SmartDownloadBody } from "./smart-downloads.service";

/** Most downloads one profile may have waiting for a running slot; a request beyond it is refused. */
const MAX_QUEUED_DOWNLOADS_PER_PROFILE = 200;
/** Retention sweep cadence — first pass shortly after boot, then daily. */
const RETENTION_SWEEP_FIRST_DELAY_MS = 60_000;
const RETENTION_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000;
/** Sweep rows are fetched in pages of this size; a shorter page is the last one. */
const SWEEP_PAGE_SIZE = 500;

/** Refuses the call before any work: downloads must be enabled and the caller must have a profile. */
function assertDownloadsAvailable(profileId: string | undefined): asserts profileId is string {
	assertProfileId(profileId);
	if (!serverConfig.downloads.enabled)
		throw new DomainError("forbidden", "Downloads are disabled on this server", { code: "downloads.disabled" });
}

/** The file goes before its row, so a failed removal keeps the row to retry. */
async function removeDownload(row: DownloadRow, source?: DownloadSourcePath): Promise<void> {
	// awaits: sequential — the file is removed before its row, so a failed removal keeps the row to retry
	await deleteDownloadFile(row, source);
	await downloadsRepository.delete(row.id);
}

function downloadNotFound(): DomainError {
	return new DomainError("not_found", "Download not found", { code: "download_not_found" });
}

function completedDownloadCancel(): DomainError {
	return new DomainError("conflict", "Completed download cannot be cancelled", { code: "completed_download_cancel" });
}

/** The download when it belongs to the profile; another profile's id reads as absent, so ids leak nothing. */
async function findOwnedDownload(jobId: string, profileId: string): Promise<DownloadRow | null> {
	const row = await downloadsRepository.findById(jobId);
	if (!row || row.profileId !== profileId) return null;

	return row;
}

async function requireOwnedDownload(jobId: string, profileId: string): Promise<DownloadRow> {
	const row = await findOwnedDownload(jobId, profileId);
	if (!row) throw downloadNotFound();

	return row;
}

/** Media file id → title id for the rows' media files, in one batched lookup. */
async function metadataIdsOf(rows: readonly DownloadRow[]): Promise<Map<string, string>> {
	const identities = await mediaRepository.findIdentitiesByIds([...new Set(rows.map((row) => row.mediaFileId))]);

	return toMap(
		identities,
		(identity) => identity.id,
		(identity) => identity.metadataId,
	);
}

/**
 * Offline downloads: a profile queues a media file at a quality, the worker transcodes
 * it into an MP4 under `paths.downloads`, and the profile fetches the file. Each profile
 * runs at most `maxConcurrentPerProfile` downloads at once; the rest wait as `pending`.
 */
class DownloadsService {
	readonly serviceName = "DownloadsService";
	readonly logger = createLogger("DownloadsService");

	private readonly runContext: DownloadRunContext = { logger: this.logger, abortHandles: new Map() };
	private retentionTimers: { first: Timer; interval: Timer } | undefined;
	/** Retention sweeps currently in flight, with the controller shutdown aborts to stop them. */
	private readonly activeSweeps = new Set<{ controller: AbortController; promise: Promise<unknown> }>();

	/** Arms the retention sweeps. Boot calls this once; importing the module arms nothing. */
	start(): void {
		if (this.retentionTimers) return;

		const sweep = () => detach(this.sweepRetention());
		const first = setTimeout(sweep, RETENTION_SWEEP_FIRST_DELAY_MS);
		const interval = setInterval(sweep, RETENTION_SWEEP_INTERVAL_MS);
		first.unref();
		interval.unref();
		this.retentionTimers = { first, interval };
	}

	async prepare(
		profileId: string | undefined,
		mediaFileId: string,
		quality: string = DEFAULT_DOWNLOAD_QUALITY,
		permissions?: readonly Permission[],
		// A forced season queue bypasses the profile quota (reservation and disk guard still
		// apply); `promote: false` defers promotion to the bulk caller with its loaded check.
		options?: PrepareDownloadOptions,
	): Promise<DownloadJobView> {
		return await runSafely(this, "prepare", async () => {
			assertDownloadsAvailable(profileId);

			if (!mediaFileId.trim()) throw new DomainError("validation", "mediaFileId is required", { code: "downloads.media_file_required" });

			const mediaFile = await findDownloadSource(mediaFileId);
			assertFound(mediaFile, "MediaFile", mediaFileId);
			// awaits: sequential — the plugin decides the quality the duration check and the duplicate checks read
			await assertDownloadsEnabledForFilePath(mediaFile.filePath, options?.downloadsEnabledForPath);
			const resolvedQuality = await runBeforeDownloadQueue({ profileId, mediaFileId, quality });
			if (resolvedQuality !== "original" && !(mediaFile.duration && mediaFile.duration > 0)) {
				throw new DomainError("validation", "Transcoded download requires a known file duration", { code: "downloads.duration_unknown" });
			}

			const maxBytes = options?.forceQuota ? 0 : serverConfig.downloads.maxStorageBytesPerProfile;
			// The shared artifact's manifest and source stat are read before the write lock:
			// neither is part of the last-owner-delete race, so neither may extend it.
			const sharedInputs = await loadSharedDownloadInputs(mediaFile, resolvedQuality);
			// Dedupe, pending cap, shared-artifact reuse, disk space and the insert are one immediate
			// transaction, so a concurrent prepare cannot pass the same checks after this one reads
			// them; the shared artifact's existence check inside holds the same write lock the
			// last-owner delete takes before removing the file.
			const row = await unitOfWorkRepository.run(
				async () => {
					if (await downloadsRepository.hasActiveByProfileOrSourceQuality(profileId, mediaFileId, mediaFile, resolvedQuality)) {
						throw new DomainError("conflict", "This download is already in progress", { code: "downloads.in_progress" });
					}

					if ((await downloadsRepository.countPendingByProfile(profileId)) >= MAX_QUEUED_DOWNLOADS_PER_PROFILE) {
						throw new DomainError("conflict", "This profile already has too many downloads waiting", { code: "downloads.queue_full" });
					}

					const sharedRow = await insertSharedCompletedDownload({
						profileId,
						mediaFileId,
						sourceFilePath: mediaFile.filePath,
						sourceEpisodeId: mediaFile.episodeId,
						quality: resolvedQuality,
						maxBytes,
						maxPending: MAX_QUEUED_DOWNLOADS_PER_PROFILE,
						...sharedInputs,
					});
					if (sharedRow) return sharedRow;

					// The source size is the reservation: it is charged against the quota
					// from queueing until the download finishes, fails or is cancelled.
					const reservedBytes = mediaFile.size ?? 0;
					await assertDownloadDiskSpace(reservedBytes + (await downloadsRepository.activeReservedBytes()));

					return await downloadsRepository.insertWithinQuota(
						{ profileId, mediaFileId, quality: resolvedQuality, sizeBytes: reservedBytes },
						{ maxBytes, maxPending: MAX_QUEUED_DOWNLOADS_PER_PROFILE },
					);
				},
				{ immediate: true },
			);

			if (row.status === "pending" && options?.promote !== false) await this.promoteQueued(profileId);

			// The row was just inserted here: its title id is the source read's, and no pin can exist for its fresh id.
			return toDownloadView(row, mediaFile.metadataId, permissions, false);
		});
	}

	/**
	 * Queues every episode of a season with its default media file (or its first one). A season whose estimated size
	 * does not fit the free storage is refused unless `force` is set. Each episode reports its own outcome.
	 */
	async queueSeason(
		profileId: string | undefined,
		body: { seasonId: string; quality?: string | undefined; force?: boolean | undefined },
		assertAccess: (mediaFileId: string) => Promise<void>,
	): Promise<BulkResult> {
		return await runSafely(this, "queueSeason", async () => {
			assertDownloadsAvailable(profileId);

			const season = await seasonsRepository.findByPrimaryId({
				primaryId: body.seasonId,
				fields: parseFields({ fields: "id,metadataId" }),
			});
			assertFound(season, "Season", body.seasonId);

			const [seasonFiles, { maxBytes, usedBytes }] = await Promise.all([collectSeasonFiles(season), getStorageQuota(profileId)]);
			const { episodeFiles, estimatedBytes } = seasonFiles;
			if (maxBytes > 0 && estimatedBytes > Math.max(0, maxBytes - usedBytes) && !body.force) {
				throw new DomainError("conflict", "This season is larger than the free download space", {
					code: "downloads.season_exceeds_quota",
					params: { estimatedBytes, freeBytes: Math.max(0, maxBytes - usedBytes) },
				});
			}

			const results: BulkItemResult[] = [];
			const downloadsEnabledForPath = await loadDownloadsEnabledForPath([...episodeFiles.values()].some((chosen) => chosen !== null));
			// Prepared without promotion, promoted once after the loop. Every per-episode
			// failure is caught inside the loop, so the promotion still runs when an
			// episode queued before a later refusal — exactly as the per-episode passes did.
			const bulk = { queued: false, forceQuota: body.force === true, promote: false, downloadsEnabledForPath };
			for (const [episodeId, chosen] of episodeFiles) {
				if (!chosen) {
					results.push({ id: episodeId, status: "error", code: "downloads.no_media_file" });
					continue;
				}

				try {
					await assertAccess(chosen.mediaFileId);
					if ((await this.prepare(profileId, chosen.mediaFileId, body.quality, undefined, bulk)).status === "pending") bulk.queued = true;
					results.push({ id: episodeId, status: "ok" });
				} catch (error) {
					results.push({ id: episodeId, status: "error", code: bulkErrorCodeOf(error, "downloads.queue_failed") });
				}
			}
			if (bulk.queued) await this.promoteQueued(profileId);

			const failed = results.filter((result) => result.status === "error").length;

			return { dryRun: false, summary: { ok: results.length - failed, failed, skipped: 0 }, results };
		});
	}

	/** Previews the smart-download queue without enqueueing anything. */
	async smartDownloadPlan(profileId: string | undefined, body: SmartDownloadBody): Promise<SmartDownloadPlan> {
		// Checked before runSafely: a plan asked for while downloads are off is a normal refusal, not a service error to log.
		assertDownloadsAvailable(profileId);

		return await runSafely(
			this,
			"smartDownloadPlan",
			async () => {
				const plan = await planSmartDownloadsForProfile(profileId, body);
				if (plan.queue.length > 0) {
					const paths = await mediaRepository.findPathsByIds(plan.queue.map((item) => item.mediaFileId));
					await assertDownloadsEnabledForPaths(plan.queue.map((item) => paths.get(item.mediaFileId)?.filePath ?? ""));
				}

				return plan;
			},
			{ expectedErrorCodes: ["downloads.disabled"] },
		);
	}

	/** Plans the queue and enqueues it through the normal download runner. */
	async queueSmartDownloads(
		profileId: string | undefined,
		body: SmartDownloadBody,
		assertAccess: (mediaFileId: string) => Promise<void>,
	): Promise<BulkResult & { plan: SmartDownloadPlan }> {
		return await runSafely(this, "queueSmartDownloads", async () => {
			assertDownloadsAvailable(profileId);

			// As in queueSeason: prepared without promotion, promoted once after the queue;
			// the planned queue catches every per-episode failure itself, so earlier
			// episodes stay promoted exactly as the per-episode passes promoted them.
			const queued = { pending: false };
			const outcome = await queueSmartDownloadsForProfile(profileId, body, assertAccess, async (mediaFileId, downloadsEnabledForPath) => {
				if (
					(await this.prepare(profileId, mediaFileId, body.quality, undefined, { promote: false, downloadsEnabledForPath })).status ===
					"pending"
				)
					queued.pending = true;
			});
			if (queued.pending) await this.promoteQueued(profileId);

			return outcome;
		});
	}

	/** One filtered, sorted page of the profile's downloads; the read lives in the profile-reads module. */
	async list(
		profileId: string,
		query: DownloadsListQuery = {},
		permissions?: readonly Permission[],
		included?: ReadonlySet<string>,
	): Promise<DownloadsListPage> {
		return await listDownloadsForProfile(profileId, query, permissions, included);
	}

	/** One page of every profile's downloads for the admin overview, with the counts per status for its counters. */
	async listAllPage(query: AdminDownloadJobsQuery, permissions?: readonly Permission[]) {
		assertDateRange(query.from, query.to);

		const pagination = resolvePageParams(query, { defaultLimit: 50 });
		const [result, counts] = await Promise.all([
			downloadsRepository.findPage({ ...query, limit: pagination.limit, offset: pagination.offset }),
			downloadsRepository.countByStatus(query),
		]);
		const [metadataIds, pinnedIds] = await Promise.all([
			metadataIdsOf(result.data),
			downloadsRepository.findPinnedIds(result.data.map((row) => row.id)),
		]);
		const fields = parseFields({ fields: query.fields });

		const meta = createPageResponse({ total: result.total, pagination });

		return {
			...meta,
			hasMore: meta.page < meta.totalPages,
			data: result.data.map((row) =>
				applyFields(
					{
						...toDownloadView(row, metadataIds.get(row.mediaFileId) ?? null, permissions, pinnedIds.has(row.id)),
						profileId: row.profileId,
					},
					fields,
				),
			),
			counts,
		};
	}

	/** Ownership-checked variants — a profile only ever sees its own jobs. */
	/** One owned job with its pin and title fields; the read lives in the profile-reads module. */
	async getJobViewForProfile(
		jobId: string,
		profileId: string,
		permissions?: readonly Permission[],
		options?: { included?: ReadonlySet<string> | undefined; fields?: string | undefined },
	): Promise<(DownloadJobView & Partial<DownloadDisplayFields>) | null> {
		return await getProfileJobView(jobId, profileId, permissions, options);
	}

	/** The owned download row; a route that also checks access or retries threads it through instead of reading the row twice. */
	async ownedDownloadForProfile(jobId: string, profileId: string): Promise<DownloadRow> {
		return await requireOwnedDownload(jobId, profileId);
	}

	/** The finished file of an ownership-checked row; a missing artifact answers the same not-found as a missing job. */
	async resolveFileForRow(row: DownloadRow): Promise<{ fileName: string; blob: Blob }> {
		const file = await resolveDownloadFile(row);
		if (!file) throw downloadNotFound();

		return file;
	}

	async cancelForProfile(jobId: string, profileId: string): Promise<{ success: true }> {
		await requireOwnedDownload(jobId, profileId);

		return await this.cancel(jobId);
	}

	async deleteForProfile(jobId: string, profileId: string): Promise<{ success: true }> {
		await requireOwnedDownload(jobId, profileId);

		return await this.delete(jobId);
	}

	/** Cancels in-flight ffmpeg runs and removes every download row and artifact of the profiles being deleted. */
	async deleteAllForProfiles(profileIds: readonly string[]): Promise<void> {
		await deleteDownloadsForProfiles((downloadId) => this.killInFlight(downloadId), this.logger, profileIds);
	}

	/** Starts a failed or cancelled download again with the same file and quality, from an ownership-checked row (its own profile queues the replacement). The old row is replaced once the new one is queued. */
	async retryForRow(row: DownloadRow, permissions?: readonly Permission[]): Promise<DownloadJobView> {
		if (row.status !== "failed" && row.status !== "cancelled") {
			throw new DomainError("conflict", "Only failed or cancelled downloads can be retried", {
				code: "downloads.not_retryable",
				params: { status: row.status },
			});
		}

		// awaits: sequential — the replacement is prepared before the old job is deleted
		const view = await this.prepare(row.profileId, row.mediaFileId, row.quality, permissions);
		await this.delete(row.id);

		return view;
	}

	/** Bulk actions reuse the per-job handlers through the bounded runner. */
	async bulk(
		profileId: string | undefined,
		body: { action: "cancel" | "retry" | "delete"; jobIds: string[] },
		assertAccess: (mediaFileId: string) => Promise<void>,
		permissions?: readonly Permission[],
	): Promise<BulkResult> {
		return await runSafely(this, "bulk", async () => {
			assertDownloadsAvailable(profileId);

			return await runBulkDownloadAction(profileId, body, this, assertAccess, permissions);
		});
	}

	async cancel(downloadId: string): Promise<{ success: true }> {
		const row = await downloadsRepository.findById(downloadId);
		if (!row) throw downloadNotFound();
		if (row.status === "completed") throw completedDownloadCancel();

		const cancelled = await downloadsRepository.cancelIfNotCompleted(downloadId);
		if (!cancelled) {
			const current = await downloadsRepository.findById(downloadId);
			if (!current) throw downloadNotFound();

			throw completedDownloadCancel();
		}

		if (row.status !== "cancelled") emitDownloadUpdated(cancelled.profileId, cancelled.id, "cancelled");
		this.killInFlight(downloadId);
		await deleteDownloadFile(cancelled);

		return { success: true };
	}

	/** Idempotent by contract — deleting an already-removed job still succeeds, while cancel is a state transition and reports missing jobs as 404. */
	async delete(downloadId: string): Promise<{ success: true }> {
		const row = await downloadsRepository.findById(downloadId);
		if (row) {
			this.killInFlight(downloadId);
			await removeDownload(row);
		}

		return { success: true };
	}

	/**
	 * Boot reconciliation: a download interrupted by a crash/restart is stuck in
	 * `pending`/`processing` with no live ffmpeg, which blocks the profile's only
	 * active slot. Re-check the source, fail it when the file is gone, otherwise
	 * reset to `pending` and re-enqueue the processor (the worker dedupe key keeps
	 * this single-shot even when the job row was already recovered). Leftovers go first.
	 */
	async reconcileOnStartup(): Promise<number> {
		const stale = await downloadsRepository.findByStatuses(["pending", "processing"]);
		let requeued = 0;
		for (const row of stale) {
			const mediaFile = await findDownloadSource(row.mediaFileId);
			if (!mediaFile?.filePath) {
				await failMissingSource(row);
				continue;
			}

			await discardStaleDownloadOutput(row, mediaFile.filePath, mediaFile.fileName);

			if (!(await downloadsRepository.requeueIfActive(row.id))) continue;

			await enqueueDownloadsProcess(row.id);
			requeued++;
		}

		return requeued;
	}

	/** Marks a download failed unless it already finished or was cancelled; its leftover output goes with it. */
	async markFailed(downloadId: string, errorCode: string): Promise<void> {
		const row = await downloadsRepository.findById(downloadId);
		if (!row) return;
		if (!(await downloadsRepository.failIfActive(downloadId, errorCode))) return;

		emitDownloadUpdated(row.profileId, row.id, "failed");
		this.killInFlight(downloadId);
		await deleteDownloadFile(row);
		detach(this.promoteQueued(row.profileId));
	}

	/**
	 * Runs one download job inside the worker: pending → processing → ffmpeg MP4 (faststart) → completed, after rechecking live access before claiming a slot. Only a free running slot starts it; otherwise it waits
	 * and is started when a slot frees up.
	 */
	async process(downloadId: string, options: DownloadRunOptions = {}): Promise<void> {
		const pending = await loadPendingDownload(downloadId);
		if (!pending) return;

		const { profileId } = pending.row;
		if (await cancelIfDownloadAccessRevoked(pending, this.runContext)) {
			detach(this.promoteQueued(profileId));

			return;
		}

		if (!(await downloadsRepository.claimForProcessing(downloadId, profileId, serverConfig.downloads.maxConcurrentPerProfile))) return;

		try {
			await runClaimedDownload(this.runContext, pending, options);
		} finally {
			detach(this.promoteQueued(profileId));
		}
	}

	/** Deletes completed/failed/cancelled downloads older than the retention window. */
	async sweepExpired(signal?: AbortSignal): Promise<{ removed: number }> {
		const retentionDays = serverConfig.downloads.retentionDays;
		if (retentionDays <= 0) return { removed: 0 };

		return await this.removePages(
			(limit) => downloadsRepository.findExpired(retentionDays, limit),
			"Retention sweep failed for a download",
			"Retention sweep removed downloads",
			signal,
		);
	}

	/**
	 * Daily cleanup of finished downloads whose media file was fully watched at least
	 * `downloads.autoDeleteWatchedDays` ago. Pinned rows and active jobs are never
	 * candidates; 0 disables the sweep.
	 */
	async sweepAutoDeleteWatched(signal?: AbortSignal): Promise<{ removed: number }> {
		const days = serverConfig.downloads.autoDeleteWatchedDays;
		if (days <= 0) return { removed: 0 };

		return await this.removePages(
			(limit) => downloadsRepository.findWatchedExpired(days, limit),
			"Watched-download cleanup failed",
			"Removed watched downloads",
			signal,
		);
	}

	/**
	 * Counts the downloads the watched-retention sweep would delete right now for the requesting profile, and reports the configured delay. No profile id (the admin twin) counts every profile.
	 * Deliberately not rating-filtered: it describes the real sweep over the profile's rows (including any the ceiling now hides), so cleanup stays reachable and predictable.
	 */
	async previewAutoDeleteWatched(profileId?: string): Promise<{ count: number; retentionDays: number }> {
		const retentionDays = serverConfig.downloads.autoDeleteWatchedDays;
		if (retentionDays <= 0) return { count: 0, retentionDays };

		return { count: await downloadsRepository.countWatchedExpired(retentionDays, profileId), retentionDays };
	}

	/** A profile pins or unpins one of its own downloads; a foreign id reads as not found. */
	async setPinnedForProfile(jobId: string, profileId: string, pinned: boolean): Promise<{ success: true }> {
		await requireOwnedDownload(jobId, profileId);
		if (pinned) await downloadsRepository.pin(jobId);
		else await downloadsRepository.unpin(jobId);

		return { success: true };
	}

	/** Dry-run view of the artifact sweep, delegated so the boot path never deletes an adoptable directory. */
	async reportOrphanArtifacts(): Promise<OrphanArtifactsReport> {
		return await reportOrphanArtifacts();
	}

	/**
	 * Removes artifact directories no download row references, in both layouts:
	 * legacy directories after their row is gone, and by-path trees a crashed
	 * or failed run left behind. A directory with a manifest is adoptable
	 * after a database reset and is always kept. This sweep runs regardless
	 * of the retention window — retention governs finished downloads, and an
	 * orphan is referenced by none.
	 */
	async sweepOrphanArtifacts(): Promise<{ removed: number }> {
		const report = await this.reportOrphanArtifacts();
		if (report.adoptable.length > 0) {
			this.logger.info("Keeping download artifacts that a fresh database can adopt", { count: report.adoptable.length });
		}

		const removed = await removeOrphanArtifacts(report.orphans);
		if (removed > 0) {
			this.logger.info("Removed artifacts of deleted downloads", {
				removed,
				orphanDirectories: report.orphans.length,
				adoptableKept: report.adoptable.length,
			});
		}

		return { removed };
	}

	/**
	 * Stops the retention sweeps so none of them touches the database after shutdown has closed
	 * it: clears the timers, aborts every sweep still in flight and awaits their settling
	 * (the shutdown step's own budget bounds the wait). Async since the sweeps became
	 * awaitable; the step runner already accepts a promise.
	 */
	async shutdown(): Promise<void> {
		clearTimeout(this.retentionTimers?.first);
		clearInterval(this.retentionTimers?.interval);
		this.retentionTimers = undefined;

		for (const entry of this.activeSweeps) entry.controller.abort();
		await Promise.allSettled([...this.activeSweeps].map((entry) => entry.promise));
	}

	/**
	 * Removes candidate rows in bounded pages; one unremovable file must not abort the whole
	 * sweep. The run registers itself (with its own controller, linked to the caller's signal)
	 * in `activeSweeps` for the run's duration, so `shutdown()` can abort and await it;
	 * cancellation is checked between pages and between rows — never inside a row's removal,
	 * whose file-then-row atomicity belongs to `removeDownload`.
	 */
	private async removePages(
		fetchPage: (limit: number) => Promise<DownloadRow[]>,
		failureMessage: string,
		summaryMessage: string,
		signal?: AbortSignal,
	): Promise<{ removed: number }> {
		const controller = new AbortController();
		const entry = { controller, promise: Promise.resolve<{ removed: number }>({ removed: 0 }) };
		this.activeSweeps.add(entry);
		const promise = (async (): Promise<{ removed: number }> => {
			try {
				const sweepSignal = linkSignals(controller.signal, signal);
				let removed = 0;
				// Loop until a short page comes back — the sweep may span thousands of rows.
				for (;;) {
					throwIfAborted(sweepSignal);
					const rows = await fetchPage(SWEEP_PAGE_SIZE);
					if (rows.length === 0) break;

					// One chunked read of the page's sources instead of resolving each row's source
					// path inside its removal; removals stay sequential, so the last-owner check in
					// download-files.utils still reads the rows still present at each row's turn.
					const sources = await mediaRepository.findPathsByIds(rows.map((row) => row.mediaFileId));

					let progressed = false;
					for (const row of rows) {
						// Outside the per-row try below: cancellation stops the sweep, it is not a
						// removable-row failure to log and continue past.
						throwIfAborted(sweepSignal);
						// One EBUSY/EACCES must not abort the whole sweep.
						try {
							await removeDownload(row, sources.get(row.mediaFileId));
							removed++;
							progressed = true;
						} catch (error) {
							this.logger.warn(failureMessage, { downloadId: row.id, error: errorMessage(error) });
						}
					}

					// No row could be removed → stop instead of re-fetching the same page forever.
					if (!progressed || rows.length < SWEEP_PAGE_SIZE) break;
				}

				if (removed > 0) this.logger.info(summaryMessage, { removed });

				return { removed };
			} finally {
				this.activeSweeps.delete(entry);
			}
		})();
		entry.promise = promise;
		return await promise;
	}

	/**
	 * Enqueues the profile's oldest waiting downloads, as many as it has free running slots. The worker claims a slot
	 * when it runs, so a download that is enqueued twice is harmless. Never rejects: a failure is only logged.
	 */
	private async promoteQueued(profileId: string): Promise<void> {
		try {
			const freeSlots = serverConfig.downloads.maxConcurrentPerProfile - (await downloadsRepository.countProcessingByProfile(profileId));
			if (freeSlots <= 0) return;

			for (const row of await downloadsRepository.findPendingByProfile(profileId, freeSlots)) {
				await enqueueDownloadsProcess(row.id);
			}
		} catch (error) {
			this.logger.warn("Could not start the queued downloads", { profileId, error: errorMessage(error) });
		}
	}

	/** Ends the ffmpeg run of a download, if this process is running one. */
	private killInFlight(downloadId: string): void {
		this.runContext.abortHandles.get(downloadId)?.();
	}

	private async sweepRetention(): Promise<void> {
		try {
			// awaits: sequential — orphan artifacts are found only after expired downloads are removed
			await this.sweepExpired();
			await this.sweepOrphanArtifacts();
		} catch (error) {
			// Shutdown cancelling the sweep mid-removal is the expected stop, not a failure:
			// the cancellation error also keeps the orphan pass below from starting.
			if (error instanceof CancellationError) return;

			this.logger.warn("Retention sweep failed", { error });
		}
	}
}

export const downloadsService = new DownloadsService();
