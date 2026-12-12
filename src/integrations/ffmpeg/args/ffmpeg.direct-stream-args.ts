import type { PlaybackDecision, TranscodeConfig } from "@reelvault/sdk/common";
import {
	buildDecisionStreamMapArgs,
	buildHlsMuxerArgs,
	buildMetadataStripArgs,
	hevcTagArgs,
} from "@/integrations/ffmpeg/output/ffmpeg.hls-muxer";

export function buildDirectStreamOutputArgs(
	decision: PlaybackDecision,
	config: TranscodeConfig,
	startNumber: number,
	segmentPattern: string,
): string[] {
	// `-c copy` is I/O-bound, so remuxing needs no `-threads` decoder/encoder budget.
	return [
		...buildMetadataStripArgs(),
		"-codec:v:0",
		"copy",
		...hevcTagArgs(decision.videoCodec),
		"-codec:a:0",
		"copy",
		...buildDecisionStreamMapArgs(decision),
		...buildHlsMuxerArgs(config, startNumber, segmentPattern),
	];
}
