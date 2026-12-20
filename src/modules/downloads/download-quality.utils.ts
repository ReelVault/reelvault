import { DOWNLOAD_QUALITIES, type DownloadQuality } from "@/integrations/drizzle-orm/constants/downloads.constants";
import { buildNoUpscaleFitPadFilter } from "@/integrations/ffmpeg/args/ffmpeg.filters";
import { resolveDownloadThreads } from "@/integrations/ffmpeg/args/ffmpeg.threads";
import { buildStreamMapArgs } from "@/integrations/ffmpeg/output/ffmpeg.hls-muxer";
import { parseColonSeparatedSeconds } from "@/utils/time/time.utils";

export const DEFAULT_DOWNLOAD_QUALITY: DownloadQuality = "720p-mobile";
const DOWNLOAD_QUALITIES_SET = new Set<string>(DOWNLOAD_QUALITIES);

export interface DownloadQualitySpec {
	/** Output width; 0 = keep source. */
	width: number;
	/** Output height; 0 = keep source. */
	height: number;
	/** Video bitrate in kbps; 0 = stream copy (original only). */
	videoBitrateKbps: number;
}

const SPECS: Record<DownloadQuality, DownloadQualitySpec> = {
	original: { width: 0, height: 0, videoBitrateKbps: 0 },
	"1080p-high": { width: 1920, height: 1080, videoBitrateKbps: 6000 },
	"720p-mobile": { width: 1280, height: 720, videoBitrateKbps: 2500 },
	"480p-low": { width: 854, height: 480, videoBitrateKbps: 1200 },
};

export function isDownloadQuality(value: string): value is DownloadQuality {
	return DOWNLOAD_QUALITIES_SET.has(value);
}

export function resolveDownloadQuality(quality: string): DownloadQualitySpec {
	return isDownloadQuality(quality) ? SPECS[quality] : SPECS[DEFAULT_DOWNLOAD_QUALITY];
}

/** ffmpeg `-ss`-style progress time (`[[HH:]MM:]SS.xx`) → seconds (0 on invalid input). */
export function ffmpegTimeToSeconds(value: string): number {
	return parseColonSeparatedSeconds(value) || 0;
}

/**
 * Decoder-side thread cap for a download re-encode. `original` stream-copies,
 * so nothing is decoded there. The budget is the same one the encoder split
 * uses: an uncapped decoder starts about one thread per core beside every
 * download. Decoded frames are identical at any thread count.
 */
export function buildDownloadInputArgs(quality: DownloadQuality, activeDownloads = 1): string[] {
	if (quality === "original") return [];

	return ["-threads", String(resolveDownloadThreads(activeDownloads))];
}

/**
 * Output args for an offline-download MP4. `original` stream-copies (source
 * must already be MP4-compatible — the job fails with a clear error otherwise),
 * the re-encode presets scale down to the target size (never up: a smaller
 * source encodes at its own size, below the nominal quality label) and cap
 * the bitrate.
 */
export function buildDownloadOutputArgs(quality: DownloadQuality, sourceDurationSeconds: number, activeDownloads = 1): string[] {
	const spec = resolveDownloadQuality(quality);
	if (quality === "original") {
		// `?` keeps video-only sources downloadable — a hard `0:a:0` aborts ffmpeg.
		return [...buildStreamMapArgs({}), "-c", "copy", "-movflags", "+faststart"];
	}

	const durationGuard = sourceDurationSeconds > 0 ? ["-t", String(Math.ceil(sourceDurationSeconds))] : [];

	return [
		...buildStreamMapArgs({}),
		"-vf",
		buildNoUpscaleFitPadFilter(spec.width, spec.height),
		"-c:v",
		"libx264",
		"-threads",
		String(resolveDownloadThreads(activeDownloads)),
		"-preset",
		"veryfast",
		"-b:v",
		`${spec.videoBitrateKbps}k`,
		"-maxrate",
		`${Math.round(spec.videoBitrateKbps * 1.25)}k`,
		"-bufsize",
		`${spec.videoBitrateKbps * 2}k`,
		"-c:a",
		"aac",
		"-b:a",
		"192k",
		"-movflags",
		"+faststart",
		...durationGuard,
	];
}
