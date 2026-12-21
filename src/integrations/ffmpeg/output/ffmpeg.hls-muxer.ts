import { join } from "node:path";

import type { PlaybackDecision, TranscodeConfig } from "@reelvault/sdk/common";

import { systemSettingsStore } from "@/config/system-settings.store";
import { normalizePath } from "@/utils/filesystem/path.utils";

/** Which streams a command takes from the source. */
export interface StreamMapOptions {
	/** The video stream index, or undefined for the first video stream. */
	videoStreamIndex?: number | undefined;
	/** The audio stream index, or undefined for the first audio stream. */
	audioStreamIndex?: number | undefined;
	/** Drop the source subtitle streams (`-map -0:s`). */
	dropSubtitles?: boolean | undefined;
}

/**
 * `-map` args selecting the video stream and the (possibly remapped) audio
 * stream. The video selector must name the same stream the decision described:
 * `0:v:0` would silently map the first video track when a later one was chosen.
 */
export function buildStreamMapArgs(options: StreamMapOptions): string[] {
	// `0:a:0?` — the trailing `?` keeps silent files playable: a hard `0:a:0`
	// makes ffmpeg abort with "matches no streams" for video-only sources.
	const audioSelector = options.audioStreamIndex === undefined ? "0:a:0?" : `0:${options.audioStreamIndex}?`;
	const videoSelector = options.videoStreamIndex === undefined ? "0:v:0" : `0:${options.videoStreamIndex}`;
	const args = ["-map", videoSelector, "-map", audioSelector];
	if (options.dropSubtitles) args.push("-map", "-0:s");

	return args;
}

/** The decision fields that select source streams. */
export interface DecisionStreamMap {
	readonly audioStreamIndex?: number | undefined;
	readonly videoStreamIndex?: number | undefined;
}

/**
 * `-map` args for a playback decision: the chosen video and audio streams,
 * without the source subtitles.
 */
export function buildDecisionStreamMapArgs(decision: DecisionStreamMap): string[] {
	return buildStreamMapArgs({
		videoStreamIndex: decision.videoStreamIndex,
		audioStreamIndex: decision.audioStreamIndex,
		dropSubtitles: true,
	});
}

/** Strip source metadata and chapters — neither is meaningful for an HLS stream. */
export function buildMetadataStripArgs(): string[] {
	return ["-map_metadata", "-1", "-map_chapters", "-1"];
}

const HEVC_CODECS = new Set(["hevc", "h265"]);

/**
 * `-tag:v:0 hvc1` for a copied HEVC stream. The MP4 muxer defaults to `hev1`,
 * which Apple clients and MSE refuse; an encoded stream is H.264 and needs no tag.
 */
export function hevcTagArgs(videoCodec: string | null | undefined): string[] {
	if (!(videoCodec && HEVC_CODECS.has(videoCodec.toLowerCase()))) return [];

	return ["-tag:v:0", "hvc1"];
}

/**
 * AAC copied out of MPEG-TS/ADTS carries per-frame ADTS headers, which the MP4 muxer
 * rejects ("Malformed AAC bitstream"). The filter turns them into a stream-level config
 * and passes MP4/Matroska AAC through untouched. It fails on any other codec, so it is
 * added only when the decision names a copied AAC track.
 */
export function aacCopyBitstreamArgs(decision: Pick<PlaybackDecision, "audioTranscode" | "reasons">): string[] {
	if (decision.audioTranscode) return [];
	if (decision.reasons?.audio.params?.codec !== "aac") return [];

	return ["-bsf:a:0", "aac_adtstoasc"];
}

/**
 * Builds an HLS output path with forward slashes. FFmpeg's HLS muxer derives
 * the fMP4 init segment's directory from the playlist path with
 * `strrchr(path, '/')` (libavformat/hlsenc.c, `base_output_dirname`); a native
 * Windows path contains none, so `init.mp4` landed in FFmpeg's working
 * directory instead of the session directory (trac #6541 behavior, still
 * present for `\` in current releases). Forward slashes are valid output paths
 * on every platform.
 */
export function buildHlsOutputPath(outputDir: string, fileName: string): string {
	return normalizePath(join(outputDir, fileName));
}

/**
 * fMP4 HLS muxer args shared by every streaming strategy. `startNumber > 0`
 * signals a seek restart, which requires `discont_start` so hls.js treats the
 * new segment range as a discontinuity rather than a continuation.
 */
export function buildHlsMuxerArgs(config: TranscodeConfig, startNumber: number, segmentPattern: string): string[] {
	return [
		"-max_muxing_queue_size",
		`${systemSettingsStore.get("stream.hlsMaxMuxingQueueSize")}`,
		"-avoid_negative_ts",
		"make_zero",
		"-f",
		"hls",
		"-max_delay",
		"5000000",
		"-hls_segment_type",
		"fmp4",
		"-hls_fmp4_init_filename",
		"init.mp4",
		"-hls_playlist_type",
		"event",
		"-hls_time",
		`${config.hlsSegmentDuration}`,
		"-hls_list_size",
		"0",
		"-hls_base_url",
		"segments/",
		"-hls_flags",
		startNumber > 0 ? "independent_segments+temp_file+discont_start" : "independent_segments+temp_file",
		...(startNumber > 0 ? ["-hls_segment_options", "movflags=+frag_discont"] : []),
		"-start_number",
		`${startNumber}`,
		"-hls_segment_filename",
		segmentPattern,
	];
}

export function segmentStartNumber(startTime: number, config: TranscodeConfig): number {
	return Math.floor(startTime / config.hlsSegmentDuration);
}
