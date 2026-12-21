import { DOWNLOAD_QUALITIES, type DownloadQuality } from "@/integrations/drizzle-orm/constants/downloads.constants";
import { buildNoUpscaleFitPadFilter } from "@/integrations/ffmpeg/args/ffmpeg.filters";
import { resolveDownloadThreads } from "@/integrations/ffmpeg/args/ffmpeg.threads";
import { getEffectiveHwaccel } from "@/integrations/ffmpeg/capabilities/ffmpeg.capabilities";
import { type DetectedHwaccel, hardwareDecodeArgs, SOFTWARE_HWACCEL } from "@/integrations/ffmpeg/capabilities/hwaccel.utils";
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
 * Accelerator families whose hardware download encode is allowed. Any family
 * not listed keeps libx264.
 *
 * Measured 2026-12-21 on an AMD RX 7900 XT (VAAPI, FFmpeg n9.1): 60 s 720p and
 * 1080p H.264 sources, a grained variant of each, and 480p/720p/1080p download
 * presets, against libx264 at matched output size (VMAF, libvmaf). The hardware
 * encode stayed inside a 1.0 VMAF bound everywhere: worst -0.5 (720p), -0.3
 * (1080p, 1080p→720p, 480p), best +0.4 (grained 720p/1080p). CPU seconds fell
 * by 70% on a 1080p→720p downscale (19.6 → 5.7 s) and 98% on grained 1080p
 * (121 → 2.0 s), with wall time down 20-50%. Other families were not measured
 * on this host and are not enabled on the strength of this one.
 */
const MEASURED_HARDWARE_ENCODE_TYPES: ReadonlySet<DetectedHwaccel["type"]> = new Set(["vaapi"]);

/**
 * The hardware H.264 encoder a download re-encode may use, or `null` when it
 * keeps libx264: an unmeasured family, or a build where the probe found no
 * hardware H.264 encoder for it (the descriptor then reports the software one).
 */
function measuredHardwareEncoder(hw: DetectedHwaccel): string | null {
	if (!MEASURED_HARDWARE_ENCODE_TYPES.has(hw.type)) return null;
	if (hw.h264Encoder === SOFTWARE_HWACCEL.h264Encoder) return null;

	return hw.h264Encoder;
}

/**
 * Decoder-side args for a download re-encode. `original` stream-copies, so
 * nothing is decoded there. Hardware decode is quality-lossless (its output
 * differs from the software decode only at rounding: measured VMAF delta
 * ≤ 0.02) and offloads the decoder from the CPU that playback is using; frames
 * land back in system RAM because the software filters and encoder read them.
 * The thread cap is the same budget the encoder split uses: an uncapped
 * software decoder starts about one thread per core beside every download.
 * Decoded frames are identical at any thread count.
 */
export function buildDownloadInputArgs(
	quality: DownloadQuality,
	activeDownloads = 1,
	hw: DetectedHwaccel = getEffectiveHwaccel(),
): string[] {
	if (quality === "original") return [];

	// VideoToolbox can hit a hard hardware-session limit; let it decode in
	// software instead of failing the download (streaming does the same).
	const softwareDecodeFallback = hw.type === "videotoolbox" ? ["-allow_sw", "1"] : [];

	return [...hardwareDecodeArgs(hw), ...softwareDecodeFallback, "-threads", String(resolveDownloadThreads(activeDownloads))];
}

/**
 * Output args for an offline-download MP4. `original` stream-copies (source
 * must already be MP4-compatible — the job fails with a clear error otherwise),
 * the re-encode presets scale down to the target size (never up: a smaller
 * source encodes at its own size, below the nominal quality label) and cap
 * the bitrate.
 */
export function buildDownloadOutputArgs(
	quality: DownloadQuality,
	sourceDurationSeconds: number,
	activeDownloads = 1,
	hw: DetectedHwaccel = getEffectiveHwaccel(),
): string[] {
	const spec = resolveDownloadQuality(quality);
	if (quality === "original") {
		// `?` keeps video-only sources downloadable — a hard `0:a:0` aborts ffmpeg.
		return [...buildStreamMapArgs({}), "-c", "copy", "-movflags", "+faststart"];
	}

	const durationGuard = sourceDurationSeconds > 0 ? ["-t", String(Math.ceil(sourceDurationSeconds))] : [];
	const hardwareEncoder = measuredHardwareEncoder(hw);
	const videoArgs = hardwareEncoder ? hardwareVideoArgs(spec, hardwareEncoder) : softwareVideoArgs(spec, activeDownloads);

	return [...buildStreamMapArgs({}), ...videoArgs, "-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart", ...durationGuard];
}

/** The bitrate ceiling shared by both encoders: a hardware encode must honor the same size target. */
function rateControlArgs(spec: DownloadQualitySpec): string[] {
	return [
		"-b:v",
		`${spec.videoBitrateKbps}k`,
		"-maxrate",
		`${Math.round(spec.videoBitrateKbps * 1.25)}k`,
		"-bufsize",
		`${spec.videoBitrateKbps * 2}k`,
	];
}

function softwareVideoArgs(spec: DownloadQualitySpec, activeDownloads: number): string[] {
	return [
		"-vf",
		buildNoUpscaleFitPadFilter(spec.width, spec.height),
		"-c:v",
		"libx264",
		"-threads",
		String(resolveDownloadThreads(activeDownloads)),
		"-preset",
		"veryfast",
		...rateControlArgs(spec),
	];
}

/**
 * Hardware encode after a software scale + pad and an upload: the software
 * scaler is the one the libx264 path uses, and frames are uploaded once. The
 * zero-copy VAAPI scaler measured 0.5 VMAF lower on a 1080p→720p downscale
 * while using less CPU, so quality wins over the last bit of CPU here. The
 * encoder takes no `-threads`/`-preset`: its options are the driver's.
 */
function hardwareVideoArgs(spec: DownloadQualitySpec, encoder: string): string[] {
	return ["-vf", `${buildNoUpscaleFitPadFilter(spec.width, spec.height)},format=nv12,hwupload`, "-c:v", encoder, ...rateControlArgs(spec)];
}
