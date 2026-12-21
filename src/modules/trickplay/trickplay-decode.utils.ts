import { type DetectedHwaccel, hardwareDecodeArgs } from "@/integrations/ffmpeg/capabilities/hwaccel.utils";

/** The source video properties the hardware-decode gate reads. */
export interface TrickplaySourceVideo {
	codecName: string;
	width: number;
	pixelFormat: string | null;
}

/** 10-bit formats (`yuv420p10le`, `p010le`, …) as named by the probe. */
const TEN_BIT_PIXEL_FORMAT_REGEX = /(?:10)(?:le|be)$|p010/i;
const HEVC_CODEC_NAMES: ReadonlySet<string> = new Set(["hevc", "h265"]);
/** 1080p-class width: the smallest source class where hardware decode measured a win. */
const MEASURED_MIN_HW_WIDTH = 1920;

/**
 * Whether hardware decode measured faster than software for this source class.
 *
 * Measured with a 5-seek trickplay batch on a VAAPI host (wall, median):
 * 1080p and 4K HEVC 10-bit won every time (audit -37%/-34%, re-measured here
 * -38%/-48%). H.264 is deliberately left in software: its A/B sign flipped
 * between encodes (720p, 1080p and 4K each won on one source and lost on
 * another), so no H.264 class can be claimed as a win. 8-bit HEVC and sources
 * under 1080p-class width were never measured, so they keep software decode.
 */
export function shouldHardwareDecodeTrickplay(video: TrickplaySourceVideo | undefined): boolean {
	if (!video || video.width < MEASURED_MIN_HW_WIDTH) return false;
	if (!HEVC_CODEC_NAMES.has(video.codecName.toLowerCase())) return false;

	return TEN_BIT_PIXEL_FORMAT_REGEX.test(video.pixelFormat ?? "");
}

/** Decode arguments for one trickplay job: the source-class gate first, then the host's accelerator. */
export function resolveTrickplayHwDecodeArgs(video: TrickplaySourceVideo | undefined, hw: DetectedHwaccel): string[] {
	return shouldHardwareDecodeTrickplay(video) ? hardwareDecodeArgs(hw) : [];
}
