import type { PlaybackDecision, TranscodeConfig } from "@reelvault/sdk/common";
import { buildDecisionStreamMapArgs, buildHlsMuxerArgs, buildMetadataStripArgs } from "@/integrations/ffmpeg/output/ffmpeg.hls-muxer";

const HEVC_CODECS = new Set(["hevc", "h265"]);

export function buildDirectStreamOutputArgs(
	decision: PlaybackDecision,
	config: TranscodeConfig,
	startNumber: number,
	segmentPattern: string,
): string[] {
	// `-c copy` is I/O-bound, so remuxing needs no `-threads` decoder/encoder budget.
	const isHevc = decision.videoCodec && HEVC_CODECS.has(decision.videoCodec.toLowerCase());

	return [
		...buildMetadataStripArgs(),
		"-codec:v:0",
		"copy",
		...(isHevc ? ["-tag:v:0", "hvc1"] : []),
		"-codec:a:0",
		"copy",
		...buildDecisionStreamMapArgs(decision),
		...buildHlsMuxerArgs(config, startNumber, segmentPattern),
	];
}
