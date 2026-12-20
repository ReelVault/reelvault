import { systemResourcesService } from "@/config/system-resources.service";
import { clamp } from "@/utils/math/math.utils";

/** Hard ceiling for the adaptive (unconfigured) per-process thread budget. */
const MAX_ADAPTIVE_THREADS = 8;

/**
 * `-threads` budget for one streaming ffmpeg process.
 *
 * An explicit configured value always wins. Adaptive mode (configured <= 0)
 * divides the machine's ffmpeg thread budget across the concurrent streaming
 * processes so N parallel transcodes cannot each claim every core.
 *
 * `activeTranscodes` counts the streaming processes sharing the budget — the
 * transcode strategy reserves its slot before calling, so the value includes
 * the process being started and the budget is split by exactly that count.
 * Direct-stream remuxing passes 0 deliberately: `-c copy` is I/O-bound, so it
 * keeps the full machine budget un-clamped instead of splitting it.
 */
export function resolveStreamingThreads(configured: number, activeTranscodes: number): number {
	if (configured > 0) return configured;

	const budget = systemResourcesService.getFfmpegThreads();
	if (activeTranscodes <= 0) return budget;

	return clamp(Math.floor(budget / activeTranscodes), 1, MAX_ADAPTIVE_THREADS);
}

/**
 * `-threads` budget for one offline-download ffmpeg process.
 *
 * Same split as streaming's adaptive mode: a lone download (or an unknown
 * count) keeps the full machine budget, concurrent downloads divide it so
 * N parallel encodes cannot each claim every core. `activeDownloads`
 * includes the process being started.
 */
export function resolveDownloadThreads(activeDownloads: number): number {
	const budget = systemResourcesService.getFfmpegThreads();
	// Downloads also share the machine with playback: split by both pools. The
	// streaming side keeps its own split (playback has priority); only downloads
	// shrink when streams run.
	const sharing = activeDownloads + systemResourcesService.getActiveSoftwareStreams();
	if (sharing <= 1) return budget;

	return clamp(Math.floor(budget / sharing), 1, MAX_ADAPTIVE_THREADS);
}
