import type { PlaybackDecision } from "@reelvault/sdk/common";
import type { NetworkQualityProfile } from "@/modules/streaming/decisions/quality-profile.resolver";
import type { PlaybackSessionInput } from "@/modules/streaming/streaming.types";

/** The four things the player may change without restarting playback. */
export interface PlaybackSwitchRequest {
	qualityProfile?: NetworkQualityProfile | undefined;
	maxBitrateKbps?: number | undefined;
	audioStreamIndex?: number | undefined;
	/** A pinned subtitle id, or `null` to turn subtitles off. */
	subtitleId?: string | null | undefined;
}

/**
 * Rebuilds the original request with only the requested overrides. Unspecified
 * fields keep the capabilities the session was negotiated with, so a switch
 * never re-probes the client or the media file.
 */
export function applySwitchOverrides(input: PlaybackSessionInput, request: PlaybackSwitchRequest): PlaybackSessionInput {
	return {
		...input,
		network: request.qualityProfile ?? input.network,
		maxBitrate: request.maxBitrateKbps ?? input.maxBitrate,
		audioStreamIndex: request.audioStreamIndex ?? input.audioStreamIndex,
		subtitleId: request.subtitleId === undefined ? input.subtitleId : request.subtitleId,
	};
}

/** Compares the *outcome* of a switch, not the raw request: two bitrates that
 * produce the same rendition are a no-op, a different track is not. */
export function switchSignature(
	decision: Pick<PlaybackDecision, "mode" | "videoTranscode" | "audioTranscode" | "videoBitrateKbps" | "videoCodec">,
	audioStreamIndex?: number | null,
	subtitleId?: string | null,
): string {
	return [
		decision.mode,
		decision.videoTranscode ? "v" : "-",
		decision.audioTranscode ? "a" : "-",
		decision.videoBitrateKbps ?? "",
		decision.videoCodec ?? "",
		audioStreamIndex ?? "",
		subtitleId ?? "off",
	].join("|");
}
