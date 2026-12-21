import { basename } from "node:path";

import { serverConfig } from "@/config/server/server.config";
import { mapChaptersToMarkers } from "@/modules/scanner/probe/chapters-to-markers.utils";
import { mapChaptersToRows } from "@/modules/scanner/probe/chapters-to-rows.utils";
import { mapMediaFileData } from "@/modules/scanner/probe/media-probe.mapper";
import { videoParser } from "@/modules/scanner/probe/video-parser.service";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { mediaMarkersRepository } from "@/repositories/media/media-markers.repository";
import { replaceChapters } from "@/services/media/media-files/chapters.service";
import { resolveTrickplayAutoGeneration } from "@/services/trickplay/trickplay-storage.service";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { assertFound, toDomainError } from "@/utils/errors/domain.errors";
import { getFileStats } from "@/utils/filesystem/file.utils";
import type { ApplicationContext } from "@/utils/safe-execute/task-context.types";
import { isNullish } from "@/utils/types/type.utils";
import { enqueueTrickplayGenerationForLibrary } from "@/workers/definitions/media/trickplay-generate.worker";
import { toApplicationContext } from "@/workers/utils/task-context.mapper";
import { defineWorkerEnqueue } from "@/workers/utils/worker-enqueue.utils";
import { createWorkerDefinition, type WorkerEnqueueOptions } from "@/workers/worker.types";

// ─── Worker Definition ────────────────────────────────────────────────────────

export const mediaFileTechnicalRefreshWorker = createWorkerDefinition<{ mediaFileId: string }>(
	"media-file-technical-refresh",
	() => serverConfig.workers.definitions.mediaFileTechnicalRefresh,
	async (context) => await refreshMediaFileTechnicalData(context.data.mediaFileId, toApplicationContext(context)),
);

// ─── Task Function ────────────────────────────────────────────────────────────

export async function refreshMediaFileTechnicalData(mediaFileId: string, context: ApplicationContext = {}) {
	try {
		context.signal?.throwIfAborted();
		const mediaFile = await mediaRepository.findForTechnicalRefreshLean(mediaFileId);
		assertFound(mediaFile, "MediaFile", mediaFileId);

		// Stat before probing: an unchanged source needs neither ffprobe nor a
		// technical-data write, and a refresh-all pass touches every file.
		const stats = await getFileStats(mediaFile.filePath);
		// A failed probe (corrupt file) or a file that vanished between enqueue and
		// run is an expected anomaly — keep the existing technical data instead of
		// failing the job; the scanner's removal detection owns deletions.
		const skipUnreadable = (probeSucceeded: boolean, fileExists: boolean) => {
			context.logger?.warn("Technical refresh skipped — source unreadable, keeping existing technical data", {
				mediaFileId,
				filePath: mediaFile.filePath,
				probeSucceeded,
				fileExists,
			});

			return { mediaFileId, skipped: true as const, reason: "unreadable" as const };
		};
		if (!stats?.isFile()) {
			return skipUnreadable(false, false);
		}

		const sourceMtimeMs = Math.floor(stats.mtimeMs);
		if (mediaFile.size === stats.size && mediaFile.sourceMtimeMs === sourceMtimeMs) {
			return { mediaFileId, skipped: true as const, reason: "unchanged" as const };
		}

		const probe = await videoParser.probe(mediaFile.filePath, context.signal);
		if (!probe) {
			return skipUnreadable(false, true);
		}

		const data = mapMediaFileData(basename(mediaFile.filePath), probe);
		// A probe with no usable video stream or no duration cannot describe a
		// playable file — keep the stored technical data, as for an unreadable one.
		if (data.videoStreams.length === 0 || isNullish(data.duration)) {
			return skipUnreadable(true, true);
		}
		// Audio keys are compared only on this changed path: hydrate the stored streams now, not for the unchanged skip above.
		const storedMediaFile = await mediaRepository.findForTechnicalRefresh(mediaFileId);
		assertFound(storedMediaFile, "MediaFile", mediaFileId);
		const previousAudioKeys = storedMediaFile.audioStreams.map((s) => `${s.index}:${s.codecName}:${s.language ?? ""}`).join("|");
		const newAudioKeys = data.audioStreams.map((s) => `${s.index}:${s.codecName}:${s.language ?? ""}`).join("|");
		const audioChanged = previousAudioKeys !== newAudioKeys;

		// awaits: sequential — the markers are replaced only after the technical data is saved
		await mediaRepository.replaceTechnicalData({
			mediaFileId,
			data,
			size: stats.size,
			sourceMtimeMs,
		});

		// Chapter-derived intro/credits/recap markers. Scoped replace touches only
		// `source: "automatic"` rows — manual and plugin markers are never touched,
		// and chapters disappearing from the file clears the automatic set.
		await mediaMarkersRepository.replaceMarkersForMediaFile(
			mediaFileId,
			mapChaptersToMarkers(probe.chapters ?? []).map((marker) => ({
				type: marker.type,
				startSeconds: marker.startSeconds,
				endSeconds: marker.endSeconds,
				...(marker.label === null ? {} : { label: marker.label }),
			})),
			{ source: "automatic" },
		);

		// A full chapter list replaces the prior rows; a file that lost its
		// chapters clears them without touching manual or plugin markers.
		await replaceChapters(mediaFileId, mapChaptersToRows(probe.chapters ?? []));

		// Built-in trickplay: regenerate previews after the technical revision changed.
		if (serverConfig.trickplay.enabled && (await resolveTrickplayAutoGeneration(mediaFile.libraryId, mediaFile.filePath))) {
			await enqueueTrickplayGenerationForLibrary(mediaFileId, mediaFile.libraryId);
		}

		// Plugins deriving data from the source file (analysis caches, thumbnails)
		// key their freshness on (size, mtime) — tell them the revision changed.
		pluginEventBus.publish("media.file.technical-data-updated", {
			mediaFileId,
			size: stats.size,
			sourceMtimeMs,
			audioChanged,
		});

		return {
			mediaFileId,
			videoStreams: data.videoStreams.length,
			audioStreams: data.audioStreams.length,
			subtitles: data.subtitles.length,
		};
	} catch (error) {
		throw toDomainError(error, `Media file technical refresh failed: ${mediaFileId}`, "media.technical_refresh_failed");
	}
}

// ─── Enqueue Function ─────────────────────────────────────────────────────────

const mediaFileTechnicalRefreshEnqueue = defineWorkerEnqueue<{ mediaFileId: string }>(mediaFileTechnicalRefreshWorker.id, (data) => ({
	dedupeKey: data.mediaFileId,
	reference: { type: "media-file", id: data.mediaFileId },
}));

export async function enqueueMediaFileTechnicalRefresh(mediaFileId: string, options: WorkerEnqueueOptions = {}) {
	return await mediaFileTechnicalRefreshEnqueue.enqueue({ mediaFileId }, options);
}
