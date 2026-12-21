import { rename } from "node:fs/promises";
import { join } from "node:path";

import type { Logger } from "@reelvault/sdk";
import type { Subprocess } from "bun";

import { serverConfig } from "@/config/server/server.config";
import type { DownloadQuality, DownloadStatus } from "@/integrations/drizzle-orm/constants/downloads.constants";
import { ffMpegService } from "@/integrations/ffmpeg/ffmpeg.service";
import { killFfmpegProcessGracefully } from "@/integrations/ffmpeg/process/ffmpeg.process";
import { readArtifactsVolumeForPath } from "@/modules/artifacts/artifacts-budget.utils";
import { realtimeService } from "@/modules/realtime/realtime.service";
import { assertActiveStreamAccess } from "@/modules/streaming/sessions/stream-access.guard";
import { type DownloadRow, downloadsRepository } from "@/repositories/downloads/downloads.repository";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { profilesRepository } from "@/repositories/users/profiles/profiles.repository";
import { resolveConfinedLibraryFilePath } from "@/services/libraries/libraries.utils";
import { notificationsService } from "@/services/notifications/core/notifications.service";
import { resolveDownloadsPolicy } from "@/services/policies/library-policy.service";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { detachCatching } from "@/utils/async/promise.utils";
import { GIB } from "@/utils/bytes/bytes.utils";
import { DomainError, errorMessage } from "@/utils/errors/domain.errors";
import { createDirectory } from "@/utils/filesystem/directory.utils";
import { getFileStats } from "@/utils/filesystem/file.utils";
import { clamp } from "@/utils/math/math.utils";

import {
	deleteDownloadFile,
	deleteDownloadOutput,
	deleteDownloadOutputIfUnreferenced,
	downloadFileName,
	downloadPartialFileName,
} from "./download-files.utils";
import { buildDownloadInputArgs, buildDownloadOutputArgs, ffmpegTimeToSeconds } from "./download-quality.utils";
import { computeDownloadPathKey, downloadDirectoryForPath, writeDownloadManifest } from "./download-storage.utils";

/** What a run shares with the service: its logger and the kill-switches of in-flight ffmpeg runs, keyed by download id. */
export interface DownloadRunContext {
	readonly logger: Logger;
	readonly abortHandles: Map<string, () => void>;
}

/** Options of one worker run: a progress sink, and the signal that stops ffmpeg. */
export interface DownloadRunOptions {
	updateProgress?: (percent: number) => Promise<void>;
	signal?: AbortSignal;
}

/** A pending download with the source file it transcodes. */
export interface PendingDownload {
	row: DownloadRow;
	/**
	 * The stored library path. It names the artifact: its directory key, its
	 * manifest identity and its policy scope all use this value, so serving and
	 * deletion find the same file even when the library root is a symlink.
	 */
	sourcePath: string;
	/** The confined real path the transcode opens; never used to name, find or delete the artifact. */
	filePath: string;
	durationSeconds: number;
	sourceFileName: string;
	/** Source size in bytes (0 when unknown): the reservation a row queued before reservations existed still needs. */
	sourceSizeBytes: number;
}

/** Free space a download write must always leave on the downloads volume, as the artifacts budget does. */
const MIN_FREE_DISK_BYTES = GIB;

/**
 * Refuses a write of `reservedBytes` when the downloads volume cannot hold it
 * while keeping one gibibyte free. An unreadable volume does not block the
 * write: the disk then fails the write loudly instead of queueing forever.
 */
export async function assertDownloadDiskSpace(reservedBytes: number): Promise<void> {
	const volume = await readArtifactsVolumeForPath(join(serverConfig.paths.downloads, "disk-probe")).catch(() => null);
	if (!volume) return;

	const requiredBytes = Math.max(0, reservedBytes) + MIN_FREE_DISK_BYTES;
	if (volume.freeBytes < requiredBytes) {
		throw new DomainError("conflict", "The download disk does not have enough free space", {
			code: "downloads.disk_space_low",
			params: { freeBytes: volume.freeBytes, requiredBytes, reservedBytes, minimumFreeBytes: MIN_FREE_DISK_BYTES },
		});
	}
}

/** A profile's download quota: the cap and the bytes committed against it right now. */
export interface StorageQuota {
	maxBytes: number;
	usedBytes: number;
}

/** The cap and committed bytes of one profile; waiting downloads count at their reservation. */
export async function getStorageQuota(profileId: string): Promise<StorageQuota> {
	return {
		maxBytes: serverConfig.downloads.maxStorageBytesPerProfile,
		usedBytes: await downloadsRepository.storageUsedByProfile(profileId),
	};
}

/** The media file fields a download reads: where it lives, its length, its size and name, and the stored source mtime the shared-artifact freshness check compares. */
export async function findDownloadSource(mediaFileId: string) {
	return await mediaRepository.findDownloadSourceById(mediaFileId);
}

/** Tells the owning profile a download reached its new state; call only after the state write commits. */
export function emitDownloadUpdated(profileId: string, jobId: string, state: DownloadStatus): void {
	realtimeService.sendToProfile(profileId, "download:updated", { jobId, state });
}

/** Fails a download whose source media file disappeared — retrying cannot bring it back. */
export async function failMissingSource(
	download: Pick<DownloadRow, "id" | "profileId" | "mediaFileId" | "quality" | "fileName">,
): Promise<boolean> {
	if (!(await downloadsRepository.failIfActive(download.id, "download.media_missing"))) return false;

	emitDownloadUpdated(download.profileId, download.id, "failed");
	pluginEventBus.publish("download.failed", {
		downloadId: download.id,
		profileId: download.profileId,
		mediaFileId: download.mediaFileId,
		reason: "download.media_missing",
	});
	await deleteDownloadFile(download);

	return true;
}

/**
 * Removes a crashed run's leftovers from disk: its partial output always, and a
 * file at the final path (written there before runs used partial outputs) when
 * no completed row serves it. Neither can resume a transcode, so the requeued
 * job restarts from byte zero instead of ffmpeg refusing the existing output.
 */
export async function discardStaleDownloadOutput(
	row: Pick<DownloadRow, "id" | "mediaFileId" | "quality" | "fileName">,
	sourceFilePath: string,
	sourceFileName: string,
): Promise<void> {
	const fileName = row.fileName ?? downloadFileName(sourceFileName, row.quality);
	const directory = downloadDirectoryForPath(sourceFilePath, row.quality);

	// awaits: sequential — the partial goes before the final-path check reads the completed rows
	await deleteDownloadOutput(join(directory, downloadPartialFileName(fileName, row.id)));
	await deleteDownloadOutputIfUnreferenced({
		downloadId: row.id,
		mediaFileId: row.mediaFileId,
		quality: row.quality,
		outputPath: join(directory, fileName),
	});
}

/** The download and its source, when it still waits to run; a missing source fails it instead of leaving it `pending`. */
export async function loadPendingDownload(downloadId: string): Promise<PendingDownload | null> {
	const row = await downloadsRepository.findById(downloadId);
	if (!row) throw new DomainError("not_found", `Download not found: ${downloadId}`, { code: "download_not_found" });

	if (row.status !== "pending") return null;

	const mediaFile = await findDownloadSource(row.mediaFileId);
	let filePath: string | undefined;
	if (mediaFile?.filePath) filePath = await resolveConfinedLibraryFilePath(mediaFile.filePath);
	if (!(mediaFile?.filePath && filePath)) {
		// Retrying cannot bring the file back, and leaving the row `pending`
		// pinned the profile's single active-download slot forever.
		await failMissingSource(row);

		return null;
	}

	return {
		row,
		filePath,
		sourcePath: mediaFile.filePath,
		durationSeconds: mediaFile.duration ?? 0,
		sourceFileName: mediaFile.fileName,
		sourceSizeBytes: mediaFile.size ?? 0,
	};
}

/**
 * The code of a guard refusal as the job's own reason. The rating ceiling refuses a
 * hidden title as a `Metadata` that does not exist, so an API answer cannot confirm
 * the title; the job's owner already knows its own download, so the reason is named.
 */
function executionDenialCode(error: DomainError): string {
	if (error.code === "entity.not_found" && error.params?.entityType === "Metadata") return "download.rating_blocked";

	return error.code;
}

/**
 * Why a queued download may no longer run, or `null` when it still may. The checks are
 * the routes' own: the live server switch, the library's downloads policy for the
 * source path, then the stream-access guard for the owning profile (downloads block,
 * rating ceiling and plugin access policy). A repair-worthy failure (a database read
 * that throws) is not a denial and propagates for the worker's retry.
 */
async function downloadAccessDenialCode(pending: PendingDownload) {
	if (!serverConfig.downloads.enabled) return "downloads.disabled";
	if ((await resolveDownloadsPolicy(pending.sourcePath)) === "disabled") return "downloads.disabled";

	const profile = await profilesRepository.findByPrimaryIdCached(pending.row.profileId);
	try {
		await assertActiveStreamAccess({
			userId: profile?.userId,
			profileId: pending.row.profileId,
			mediaFileId: pending.row.mediaFileId,
			resource: "download",
		});
	} catch (error) {
		if (error instanceof DomainError) return executionDenialCode(error);

		throw error;
	}

	return null;
}

/**
 * Cancels a queued download whose access was revoked after it was queued; `true`
 * when it was cancelled, `false` when it may still run (or already stopped). The
 * cancellation is terminal: the quota reservation is released and the run's
 * leftover files go, so the worker neither transcodes it nor retries it.
 */
export async function cancelIfDownloadAccessRevoked(pending: PendingDownload, context: DownloadRunContext): Promise<boolean> {
	const denialCode = await downloadAccessDenialCode(pending);
	if (!denialCode) return false;
	if (!(await downloadsRepository.cancelIfActive(pending.row.id, denialCode))) return false;

	emitDownloadUpdated(pending.row.profileId, pending.row.id, "cancelled");
	context.logger.warn("Cancelled a download whose access was revoked after it was queued", {
		downloadId: pending.row.id,
		profileId: pending.row.profileId,
		code: denialCode,
	});
	await discardStaleDownloadOutput(pending.row, pending.sourcePath, pending.sourceFileName);

	return true;
}

/** The live ffmpeg process of one run; `aborted` stays set when cancellation arrives before the spawn. */
interface DownloadProcessState {
	current: Subprocess | undefined;
	aborted: boolean;
}

/**
 * Runs a download that holds a running slot: ffmpeg MP4 (faststart) → completed.
 * A `cancelled` row written mid-run makes the exit handler drop the partial file
 * instead of marking completion. A run that throws hands its slot back (`pending`),
 * so the worker's retry can claim it again and its last attempt can mark it failed.
 */
export async function runClaimedDownload(
	context: DownloadRunContext,
	pending: PendingDownload,
	options: DownloadRunOptions,
): Promise<void> {
	const { row, filePath, sourcePath, durationSeconds, sourceFileName } = pending;
	const processState: DownloadProcessState = { current: undefined, aborted: false };
	const abortProcess = () => {
		processState.aborted = true;
		const running = processState.current;
		if (!running) return;

		// SIGTERM first, SIGKILL after the grace period: a plain kill left ffmpeg
		// alive on a stalled mount, so the cancelled download kept burning CPU
		// and holding the disk.
		detachCatching(killFfmpegProcessGracefully(running));
	};
	// Register before output preparation: a cancellation during that work must
	// still stop the run before ffmpeg starts.
	context.abortHandles.set(row.id, abortProcess);

	let prepared: Awaited<ReturnType<typeof prepareOutput>> | undefined;
	try {
		// The disk is re-read before any byte is written: reservations queued
		// earlier may have been overtaken by other writes since.
		const reservedBytes = row.sizeBytes ?? pending.sourceSizeBytes;
		try {
			await assertDownloadDiskSpace(reservedBytes);
		} catch (error) {
			if (!(error instanceof DomainError) || error.code !== "downloads.disk_space_low") throw error;

			const fileName = downloadFileName(sourceFileName, row.quality);
			const directory = downloadDirectoryForPath(sourcePath, row.quality);
			await failFinalizing({
				downloadId: row.id,
				profileId: row.profileId,
				mediaFileId: row.mediaFileId,
				quality: row.quality,
				outputPath: join(directory, fileName),
				partialPath: join(directory, downloadPartialFileName(fileName, row.id)),
				errorText: "download.storage_limit",
			});

			return;
		}

		prepared = await prepareOutput(row.id, row.mediaFileId, row.quality, sourceFileName, sourcePath);
		if (processState.aborted) {
			await deleteDownloadOutput(prepared.partialPath);

			return;
		}

		const exitCode = await runFfmpeg(context, {
			downloadId: row.id,
			profileId: row.profileId,
			filePath,
			durationSeconds,
			quality: row.quality,
			outputPath: prepared.partialPath,
			options,
			processState,
			abortProcess,
		});
		await finalizeDownload({
			logger: context.logger,
			downloadId: row.id,
			profileId: row.profileId,
			mediaFileId: row.mediaFileId,
			quality: row.quality,
			sourceFilePath: sourcePath,
			directory: prepared.directory,
			fileName: prepared.fileName,
			outputPath: prepared.outputPath,
			partialPath: prepared.partialPath,
			exitCode,
			aborted: processState.aborted,
		});
	} catch (error) {
		// A run that throws (spawn failure, abort before start) hands its slot
		// back for the worker's retry; the partial it may have written belongs
		// to no completed row and is removed instead of leaking or blocking
		// the retry with an "already exists" refusal.
		if (prepared) {
			await deleteDownloadOutput(prepared.partialPath).catch((deleteError: unknown) =>
				context.logger.warn("Could not remove the download partial file", {
					downloadId: row.id,
					error: errorMessage(deleteError),
				}),
			);
		}

		await downloadsRepository.releaseClaim(row.id);
		throw error;
	} finally {
		// A newer run of the same row may have replaced this handle while this one
		// was settling: only remove the entry this run still owns.
		if (context.abortHandles.get(row.id) === abortProcess) context.abortHandles.delete(row.id);
	}
}

async function prepareOutput(
	downloadId: string,
	mediaFileId: string,
	quality: DownloadQuality,
	sourceFileName: string,
	sourceFilePath: string,
): Promise<{ directory: string; fileName: string; outputPath: string; partialPath: string }> {
	const fileName = downloadFileName(sourceFileName, quality);
	const directory = downloadDirectoryForPath(sourceFilePath, quality);
	const outputPath = join(directory, fileName);
	const partialPath = join(directory, downloadPartialFileName(fileName, downloadId));

	// awaits: sequential — leftovers are cleared before the file name is recorded and ffmpeg starts, and the
	// directory is created once, after the clearing. The partial is this run's own, so it always goes. A file
	// at the final path is a pre-fix crash leftover (runs now write the partial), so it goes only when no
	// completed row serves it — either way ffmpeg never meets an existing output and refuses with "already
	// exists". Both deletions tolerate an absent directory, and deleting a leftover prunes the directory when
	// it empties, so creating it once after the clearing covers the fresh and the leftover cases alike.
	await deleteDownloadOutput(partialPath);
	await deleteDownloadOutputIfUnreferenced({ downloadId, mediaFileId, quality, outputPath });
	await createDirectory(directory);
	await downloadsRepository.update(downloadId, { fileName });

	return { directory, fileName, outputPath, partialPath };
}

/** Progress writes must never reject into ffmpeg's callbacks: a failure is logged and the run goes on. */
function reportProgress(
	context: DownloadRunContext,
	downloadId: string,
	percent: number,
	message: string,
	step: () => Promise<unknown>,
): void {
	detachCatching(step(), (error) => context.logger.warn(message, { downloadId, percent, error: errorMessage(error) }));
}

/** Runs ffmpeg into `outputPath`; resolves with the exit code, or rejects when the process itself fails. */
function runFfmpeg(
	context: DownloadRunContext,
	params: {
		downloadId: string;
		profileId: string;
		filePath: string;
		durationSeconds: number;
		quality: DownloadQuality;
		outputPath: string;
		options: DownloadRunOptions;
		processState: DownloadProcessState;
		abortProcess: () => void;
	},
): Promise<number | null> {
	const { downloadId, profileId, filePath, durationSeconds, quality, outputPath, options, processState, abortProcess } = params;
	// Aborted after load but before spawn — a cancellation can arrive while the output is prepared.
	if (processState.aborted || options.signal?.aborted) {
		return Promise.reject(new DomainError("conflict", "Download aborted before start", { code: "downloads.aborted" }));
	}

	options.signal?.addEventListener("abort", abortProcess, { once: true });

	// ffmpeg emits progress far more often than a whole-percent display changes.
	// One tick previously cost three UPDATEs (download row + job + operation);
	// report only on whole-percent changes — ≤100 writes for any duration.
	let reportedPercent = -1;

	return new Promise<number | null>((resolve, reject) => {
		const builder = ffMpegService
			.create()
			.inputArgs(buildDownloadInputArgs(quality, context.abortHandles.size))
			.input(filePath)
			// Registered in `abortHandles` since the run claimed its slot, so the
			// map size is the in-flight download count this spawn shares with.
			.outputArgs(buildDownloadOutputArgs(quality, durationSeconds, context.abortHandles.size))
			.onProgress((progress) => {
				if (durationSeconds <= 0) return;

				const percent = clamp((ffmpegTimeToSeconds(progress.time) / durationSeconds) * 100, 0, 99);
				const wholePercent = Math.floor(percent);
				if (wholePercent === reportedPercent) return;

				reportedPercent = wholePercent;
				reportProgress(context, downloadId, percent, "Download progress persistence failed", async () => {
					await downloadsRepository.update(downloadId, { progressPercent: percent });
					realtimeService.sendToProfile(profileId, "download:progress", {
						jobId: downloadId,
						percent: wholePercent,
						state: "processing",
					});
				});
				reportProgress(context, downloadId, percent, "Download progress callback failed", async () => {
					await options.updateProgress?.(percent);
				});
			})
			.onExit((_subprocess, code, _signal, error) => {
				if (error) reject(error);
				else resolve(code);
			});
		processState.current = builder.run(outputPath);
	}).finally(() => {
		options.signal?.removeEventListener("abort", abortProcess);
	});
}

async function finalizeDownload(params: {
	logger: Logger;
	downloadId: string;
	profileId: string;
	mediaFileId: string;
	quality: DownloadQuality;
	sourceFilePath: string;
	directory: string;
	fileName: string;
	outputPath: string;
	partialPath: string;
	exitCode: number | null;
	aborted: boolean;
}): Promise<void> {
	const {
		logger,
		downloadId,
		profileId,
		mediaFileId,
		quality,
		sourceFilePath,
		directory,
		fileName,
		outputPath,
		partialPath,
		exitCode,
		aborted,
	} = params;

	const fresh = await downloadsRepository.findById(downloadId);
	if (fresh?.status === "cancelled") {
		// Only the partial is this run's: the final path may serve a shared completed row.
		await deleteDownloadOutput(partialPath);

		return;
	}

	// Rescue/shutdown aborts the handler and requeues the job. The row must stay
	// resumable: marking it failed here made the requeued job a no-op.
	if (aborted && exitCode !== 0) {
		// awaits: sequential — the row is requeued before its partial output is removed
		await downloadsRepository.requeueIfActive(downloadId);
		await deleteDownloadOutput(partialPath);

		return;
	}

	if (exitCode !== 0) {
		await failFinalizing({
			downloadId,
			profileId,
			mediaFileId,
			quality,
			outputPath,
			partialPath,
			errorText: quality === "original" ? "download.source_not_mp4" : "download.ffmpeg_failed",
		});

		return;
	}

	const outputStats = await getFileStats(partialPath);
	const sizeBytes = outputStats?.size ?? 0;
	if (sizeBytes === 0) {
		await failFinalizing({
			downloadId,
			profileId,
			mediaFileId,
			quality,
			outputPath,
			partialPath,
			errorText: "download.empty_output",
		});

		return;
	}

	const maxBytes = serverConfig.downloads.maxStorageBytesPerProfile;
	// Backstop behind the queue-time reservation: committed bytes without this
	// download's own reservation, plus the artifact's real size.
	const usedBytes = await downloadsRepository.storageUsedByProfile(profileId, downloadId);
	if (maxBytes > 0 && usedBytes + sizeBytes > maxBytes) {
		await failFinalizing({
			downloadId,
			profileId,
			mediaFileId,
			quality,
			outputPath,
			partialPath,
			errorText: "download.storage_limit",
		});

		return;
	}

	// The artifact becomes visible at its final path only now that it is complete
	// and inside the quota; the completion below is what serves it.
	await rename(partialPath, outputPath);

	if (!(await downloadsRepository.completeProcessing(downloadId, sizeBytes))) {
		await deleteOutputUnlessCompleted(downloadId, mediaFileId, quality, outputPath);

		return;
	}
	emitDownloadUpdated(profileId, downloadId, "completed");
	pluginEventBus.publish("download.completed", { downloadId, profileId, mediaFileId });
	await Promise.all([
		notifyDownloadCompleted({ downloadId, profileId, mediaFileId, fileName, logger }),
		writeCompletedDownloadManifest({ logger, downloadId, mediaFileId, sourceFilePath, directory, quality, fileName, profileId }),
	]);
}

/**
 * Records the source this artifact was built from, so a later shared reuse can
 * tell an unchanged source from one replaced in place. The file itself is the
 * record; the stored library row stands in when the file cannot be stat'ed.
 */
async function writeCompletedDownloadManifest(params: {
	logger: Logger;
	downloadId: string;
	mediaFileId: string;
	sourceFilePath: string;
	directory: string;
	quality: DownloadQuality;
	fileName: string;
	profileId: string;
}): Promise<void> {
	try {
		const source = await getFileStats(params.sourceFilePath);
		let sourceSize = source?.size ?? null;
		let sourceMtimeMs = source ? Math.floor(source.mtimeMs) : null;
		if (!source) {
			const stored = (await mediaRepository.findPathsByIds([params.mediaFileId])).get(params.mediaFileId);
			sourceSize = stored?.size ?? null;
			sourceMtimeMs = stored?.sourceMtimeMs ?? null;
		}
		await writeDownloadManifest({
			directory: params.directory,
			pathKey: computeDownloadPathKey(params.sourceFilePath, params.quality),
			filePath: params.sourceFilePath,
			sourceSize,
			sourceMtimeMs,
			quality: params.quality,
			fileName: params.fileName,
			profileId: params.profileId,
		});
	} catch (error) {
		params.logger.warn("Could not write the download manifest", { downloadId: params.downloadId, error: errorMessage(error) });
	}
}

/** Stores a notification for the profile that owns the finished download; delivery failures never fail the download. */
async function notifyDownloadCompleted(params: {
	downloadId: string;
	profileId: string;
	mediaFileId: string;
	fileName: string;
	logger: Logger;
}): Promise<void> {
	try {
		const profile = await profilesRepository.findById({ primaryId: params.profileId });
		if (!profile) return;

		await notificationsService.create({
			userId: profile.userId,
			profileId: params.profileId,
			type: "download_completed",
			title: "notification.download_completed",
			link: "/downloads",
			data: { downloadId: params.downloadId, mediaFileId: params.mediaFileId, fileName: params.fileName },
		});
	} catch (error) {
		params.logger.warn("Could not store the download notification", { downloadId: params.downloadId, error: errorMessage(error) });
	}
}

/** Drops the partial output and records why the download failed. */
async function failFinalizing(params: {
	downloadId: string;
	profileId: string;
	mediaFileId: string;
	quality: DownloadQuality;
	outputPath: string;
	partialPath: string;
	errorText: string;
}): Promise<void> {
	const { downloadId, profileId, mediaFileId, quality, outputPath, partialPath, errorText } = params;
	if (await downloadsRepository.failIfActive(downloadId, errorText)) {
		emitDownloadUpdated(profileId, downloadId, "failed");
		pluginEventBus.publish("download.failed", { downloadId, profileId, mediaFileId, reason: errorText });
		// awaits: sequential — this run's partial goes unconditionally, then a final-path leftover goes unless shared
		await deleteDownloadOutput(partialPath);
		await deleteDownloadOutputIfUnreferenced({ downloadId, mediaFileId, quality, outputPath });

		return;
	}

	// awaits: sequential — the partial goes before the final-path check reads the row state
	await deleteDownloadOutput(partialPath);
	await deleteOutputUnlessCompleted(downloadId, mediaFileId, quality, outputPath);
}

/** A failed or cancelled finalization owns the partial file; a completed row or a shared artifact does not. */
async function deleteOutputUnlessCompleted(
	downloadId: string,
	mediaFileId: string,
	quality: DownloadQuality,
	outputPath: string,
): Promise<void> {
	const row = await downloadsRepository.findById(downloadId);
	if (row?.status !== "completed") {
		await deleteDownloadOutputIfUnreferenced({ downloadId, mediaFileId, quality, outputPath });
	}
}
