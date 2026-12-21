import type { PlaybackMode, PlaybackSession, SessionLifecycleState } from "@reelvault/sdk/common";

import { systemSettingsStore } from "@/config/system-settings.store";
import { applyFields, parseFields } from "@/integrations/drizzle-orm/query/parsing/fields.parser";
import { type AudioFilterReason, isAudioFilterReason } from "@/integrations/ffmpeg/args/ffmpeg.transcode-args";
import { getEffectiveHwaccel, getToneMappingMethod } from "@/integrations/ffmpeg/capabilities/ffmpeg.capabilities";
import type { DetectedHwaccel } from "@/integrations/ffmpeg/capabilities/hwaccel.utils";
import type { ToneMappingMethod } from "@/integrations/ffmpeg/capabilities/tone-mapping.resolver";
import { type HdrStatus, isHdrStatus } from "@/modules/streaming/decisions/playback-decision.resolver";
import type { PlaybackSelection } from "@/modules/streaming/decisions/session-selection.resolver";
import { resolveStreamEncoders } from "@/modules/streaming/diagnostics/encoder-map.resolver";
import type { SessionContext } from "@/modules/streaming/runtime/session-state/session.store";
import type { StreamingSession } from "@/modules/streaming/streaming.types";
import { serializeDate } from "@/utils/time/time.utils";

/**
 * FFmpeg environment a session was created with. Diagnostics must describe the
 * process that is actually running: an admin flipping `ffmpeg.hwaccel` or the
 * tone-mapping method mid-session must not rewrite what a stream reports.
 */
export interface StreamEnvironment {
	hwaccel: DetectedHwaccel;
	toneMapMethod: ToneMappingMethod;
}

export interface ProfileSessionView {
	sessionId: string;
	mediaFileId: string;
	mode: PlaybackMode;
	state: SessionLifecycleState;
	startedAt: number;
	lastActivity: number;
	lastPositionSeconds: number | null;
	lastPaused: boolean | null;
}

/** The diagnostics payload for one session, described against the environment it was created in. */
export function buildSessionDiagnostics(session: StreamingSession, environment: StreamEnvironment | undefined) {
	const effectiveHw = environment?.hwaccel ?? getEffectiveHwaccel();
	const { videoEncoder, audioEncoder } = resolveStreamEncoders(session.decision, effectiveHw);
	const reportedHdr = session.decision.reasons?.video.params?.hdrStatus;
	const hdrStatus: HdrStatus = isHdrStatus(reportedHdr) ? reportedHdr : "direct";
	const audioParams = session.decision.reasons?.audio.params;
	const reportedFilters = audioParams?.audioFilters;
	const reportedReason = audioParams?.audioFilterReason;
	const audioFilters = typeof reportedFilters === "string" ? reportedFilters : "";
	const audioFilterReason: AudioFilterReason = isAudioFilterReason(reportedReason) ? reportedReason : "none";

	return {
		mode: session.mode,
		operationId: session.operationId,
		videoTranscode: session.decision.videoTranscode,
		audioTranscode: session.decision.audioTranscode,
		videoEncoder,
		audioEncoder,
		targetVideoBitrateKbps: session.decision.videoBitrateKbps ?? null,
		hwaccel: effectiveHw.type,
		tonemapped: session.decision.tonemap ?? false,
		toneMapMethod: environment?.toneMapMethod ?? getToneMappingMethod(),
		hdrStatus,
		audioFilters,
		audioFilterReason,
		reasons: session.decision.reasons ?? { video: { code: "unknown" }, audio: { code: "unknown" } },
		audioStreamIndex: session.decision.audioStreamIndex,
		startTime: session.startTime,
		startedAt: serializeDate(session.createdAt),
		lastActivityAt: serializeDate(session.lastActivity),
		processId: session.process?.pid ?? null,
		processExitCode: session.process?.exitCode ?? null,
		encodePositionSeconds: session.transcodePositionMs === null ? null : Number((session.transcodePositionMs / 1000).toFixed(2)),
		encodePercent: session.transcodePercent,
		encodeSpeed: session.transcodeSpeed,
	};
}

/**
 * The session as creation answered it: the stored decision plus the selection the
 * context kept verbatim. Undefined while ending or before the operation attaches.
 */
export function toPlaybackSession(session: StreamingSession, context: SessionContext, fields?: string): PlaybackSession | undefined {
	if (session.state === "ending") return undefined;

	const operationId = context.operationId ?? session.operationId;
	if (!operationId) return undefined;

	const row: PlaybackSession = {
		operationId,
		mode: session.mode,
		heartbeatIntervalMs: systemSettingsStore.get("stream.heartbeatIntervalMs"),
		sessionId: session.id,
		reasons: session.decision.reasons ?? { video: { code: "unknown" }, audio: { code: "unknown" } },
		audioStreamIndex: session.decision.audioStreamIndex ?? null,
		subtitleLanguage: context.subtitleLanguage,
		subtitlesEnabled: context.subtitlesEnabled,
		forcedSubtitlesOnly: context.forcedSubtitlesOnly,
		subtitleId: context.subtitleId,
		subtitleStreamIndex: context.subtitleStreamIndex,
		subtitleType: context.subtitleType,
	};

	return applyFields(row, parseFields({ fields }));
}

export function toProfileSessionView(session: StreamingSession): ProfileSessionView {
	return {
		sessionId: session.id,
		mediaFileId: session.mediaFileId,
		mode: session.mode,
		state: session.state,
		startedAt: session.createdAt,
		lastActivity: session.lastActivity,
		lastPositionSeconds: session.lastPositionSeconds ?? null,
		lastPaused: session.lastPaused ?? null,
	};
}

/** The subtitle fields of a created session. */
export function subtitleFields(subtitle: PlaybackSelection["subtitle"], playbackPreferences: PlaybackSelection["playbackPreferences"]) {
	return {
		subtitleLanguage: playbackPreferences.subtitleLanguage,
		subtitlesEnabled: playbackPreferences.subtitlesEnabled,
		forcedSubtitlesOnly: playbackPreferences.forcedSubtitlesOnly,
		subtitleId: subtitle?.id ?? null,
		subtitleStreamIndex: subtitle?.streamIndex ?? null,
		subtitleType: subtitle?.type ?? null,
	};
}
