import type {
	CreatePlaybackSession,
	MetadataType,
	PlaybackDecision,
	PlaybackMode,
	SessionLifecycleState,
	SmartPlaySuggestionSchema,
} from "@reelvault/sdk/common";
import type { Static } from "@sinclair/typebox";
import type { Subprocess } from "bun";

import type { EpisodeOrdering, NextUpRules, SpecialsPolicy } from "@/config/playback-rules.config";
import type { ProbeBudget } from "@/integrations/ffprobe/ffprobe.types";

import type { NetworkQualityProfile } from "./decisions/quality-profile.resolver";
import type { SessionAccessInfo } from "./runtime/session-state/session.store";

/** SDK create-session body plus the additive per-device SDR hint accepted locally. */
export type CreatePlaybackSessionWithHdr = CreatePlaybackSession & { forceSdr?: boolean | undefined };

export interface PlaybackSessionInput {
	/** Network class stamped from the trusted client IP; drives the quality profile. */
	network?: NetworkQualityProfile | undefined;
	videoCodecs?: string | undefined;
	audioCodecs?: string | undefined;
	maxBitrate?: number | undefined;
	hdrTransfers?: string | undefined;
	/** Per-device request to receive SDR even when the client probes an HDR render path. */
	forceSdr?: boolean | undefined;
	audioStreamIndex?: number | undefined;
	audioLanguage?: string | undefined;
	subtitleLanguage?: string | undefined;
	/** Pin one exact subtitle (switch) or turn subtitles off (`null`); overrides language preferences. */
	subtitleId?: string | null | undefined;
	subtitlesEnabled?: boolean | undefined;
	forcedSubtitlesOnly?: boolean | undefined;
}

export interface MediaFileInfo {
	videoCodec: string | null;
	/**
	 * Whether the file has a video stream at all. Distinguishes audio-only files
	 * (no stream, `videoCodec` null) from a stream whose codec probe came back
	 * unknown (also null) — the latter must transcode, never copy blind. Absent on
	 * hand-built infos keeps the older read of a null codec as "no video".
	 */
	hasVideoStream?: boolean | undefined;
	audioCodec: string | null;
	audioChannels?: number | undefined;
	/** Seconds the audio's first packet trails the video's; unknown (`null`/absent) when it could not be probed. */
	audioStartOffsetSeconds?: number | null | undefined;
	bitRate?: number | null | undefined;
	formatName?: string | null | undefined;
	durationSeconds?: number | null | undefined;
	sourceFps?: number | null | undefined;
	videoProfile?: string | null | undefined;
	videoPixelFormat?: string | null | undefined;
	/** HDR marker from ffprobe: `smpte2084` (HDR10/PQ) or `arib-std-b67` (HLG). */
	videoColorTransfer?: string | null | undefined;
	/** Dolby Vision profile from the DOVI configuration record. */
	doviProfile?: number | null | undefined;
}

export interface AudioStream {
	index: number;
	bitRate?: number | null | undefined;
	language: string | null;
	title?: string | null | undefined;
	isDefault: boolean;
	isCommentary?: boolean | undefined;
	isVisualImpaired?: boolean | undefined;
	codecName: string;
	/** Seconds this track's first packet trails the video's; absent when not probed. */
	startOffsetSeconds?: number | undefined;
}

export interface Subtitle {
	id: string;
	language: string;
	isDefault: boolean;
	isForced: boolean;
	isHearingImpaired?: boolean | undefined;
	machineTranslated?: boolean | undefined;
	foreignPartsOnly?: boolean | undefined;
	fps?: number | null | undefined;
	streamIndex: number | null;
	type: "embedded" | "external";
}

export interface PlaybackPreferenceOverrides {
	audioLanguage?: string | undefined;
	subtitleLanguage?: string | undefined;
	subtitlesEnabled?: boolean | undefined;
	forcedSubtitlesOnly?: boolean | undefined;
}

/** Playback-relevant slice of stored profile preferences. Optional fields fall back
 * to the configured defaults in `resolvePlaybackPreferences`. */
export interface PlaybackPreferencesInput {
	audioLanguage: string | null;
	/** How audio language is chosen; an absent value keeps the pinned behavior. */
	audioLanguageMode?: "pinned" | "profile" | "original" | undefined;
	subtitleLanguage: string | null;
	subtitleFallbackLanguages?: string | null | undefined;
	subtitlesEnabled: boolean;
	forcedSubtitlesOnly: boolean;
	autoForcedSubtitles?: boolean | undefined;
	preferHearingImpaired?: boolean | undefined;
}

export interface SmartPlay {
	suggestion: SmartPlaySuggestion | null;
	specialsCount: number;
}

export interface SmartPlayOptions {
	metadataId?: string | undefined;
	specialsPolicy?: SpecialsPolicy | undefined;
	nextUpRules?: NextUpRules | undefined;
	episodeOrder?: EpisodeOrdering | undefined;
	/** Injected so age-limit boundaries can be tested with literal dates. */
	now?: Date | undefined;
}

export type SmartPlaySuggestion = Static<typeof SmartPlaySuggestionSchema>;

export interface ProgressComputeRow {
	mediaFileId: string;
	episodeId?: string | null | undefined;
	position: number;
	duration?: number | null | undefined;
	completed: boolean;
	audioStreamIndex?: number | null | undefined;
	subtitleId?: string | null | undefined;
	updatedAt?: Date | undefined;
}

export interface PlaybackProgressComputeData {
	metadata: { type: string };
	mediaFiles: Array<{ id: string; movieId: string | null; episodeId: string | null }>;
	progressRows: Array<ProgressComputeRow & { duration?: number | null; updatedAt: Date }>;
	episodes: Array<{ id: string; episodeType?: string | null }>;
}

export interface SmartPlayComputeData {
	metadata: { type: string; numberingMode?: string | null; title?: string; releaseDate?: string | null };
	mediaFiles: Array<{
		id: string;
		movieId: string | null;
		episodeId: string | null;
		isDefault?: boolean;
		updatedAt?: Date;
		duration?: number | null | undefined;
	}>;
	progressRows: ProgressComputeRow[];
	seasons?: Array<{ id: string; seasonNumber: number }> | undefined;
	episodes: Array<{
		id: string;
		seasonId?: string | null;
		episodeNumber?: number;
		absoluteNumber?: number | null;
		episodeType?: string | null;
		title?: string | null;
	}>;
}

export interface ContinueWatchingData {
	progressRows: Array<{
		mediaFileId: string;
		metadataId: string;
		movieId: string | null;
		episodeId: string | null;
		position: number;
		duration: number;
		completed: boolean;
		audioStreamIndex: number | null;
		subtitleId: string | null;
		updatedAt: Date;
		dismissedAt?: Date | null | undefined;
	}>;
	metadataList: Array<{
		id: string;
		title: string;
		type: MetadataType;
		numberingMode: "seasonal" | "absolute" | null;
		/** When the title was added to the library (`latestMediaCreatedAt`); null when it has no files. */
		addedAt: Date | null;
	}>;
	mediaFiles: Array<{
		id: string;
		metadataId: string;
		movieId: string | null;
		episodeId: string | null;
		duration: number | null;
		isDefault: boolean;
		updatedAt: Date;
	}>;
	seasons: Array<{ id: string; metadataId: string; seasonNumber: number }>;
	episodes: Array<{
		id: string;
		seasonId: string;
		episodeNumber: number;
		absoluteNumber: number | null;
		title: string | null;
		episodeType: string | null;
	}>;
	backdrops: Array<{ metadataId: string; imageId: string; imageUpdatedAt: Date }>;
}

export interface StreamingLifecycleCallbacks {
	cancelOperation(operationId: string): Promise<unknown>;
	onSessionStarted(session: { sessionId: string; mediaFileId: string; profileId: string }): void;
	onSessionEnded(session: {
		sessionId: string;
		mediaFileId: string;
		profileId: string;
		reason: string;
		startedAt: number;
		operationId?: string | undefined;
		/** Media time the heartbeats showed as played (pauses and skipped-back time excluded). */
		playedSeconds: number;
		/** The furthest position a heartbeat reported, in media seconds. A session that reached the completion line is finished. */
		furthestPositionSeconds: number;
		/** Length of the media in seconds, when the source reported one. */
		durationSeconds: number | null;
	}): void;
}

export interface TerminatedSessionEntry {
	mediaFileId: string;
	profileId: string;
	reason: string;
	terminatedAt: number;
}

export type RequireSession = (sessionId: string, label?: string) => SessionAccessInfo;

/** Result of a release attempt — `unknown` means the session never existed (or its terminated history expired). */
export type SessionReleaseOutcome = "released" | "already-ended" | "unknown";

export interface SeekResult {
	startTime: number;
	reusedBuffer: boolean;
}

export interface HlsBufferedSegment {
	index: number;
	startTime: number;
	endTime: number;
	duration: number;
}

export interface HlsBufferRange {
	startTime: number;
	endTime: number;
	startSegment: number;
	endSegment: number;
	segmentCount: number;
}

export interface HlsBufferAnalysis {
	complete: boolean;
	segments: HlsBufferedSegment[];
	ranges: HlsBufferRange[];
	bufferedSeconds: number;
	bufferedUntil: number;
}

export interface StreamStartInput {
	sessionId: string;
	inputPath: string;
	outputDir: string;
	decision: PlaybackDecision;
	startTime?: number | undefined;
	operationId?: string | undefined;
	/** FULL-budget override for the one-shot probe retry; absent on the normal path. */
	probeBudget?: ProbeBudget | undefined;
}

export interface StreamingStrategy {
	startSession(input: StreamStartInput): Promise<Subprocess>;
}

/** In-memory playback session owned by the streaming runtime. */
export interface StreamingSession {
	readonly id: string;
	/** Media file selected when this session was created. */
	readonly mediaFileId: string;
	/** Active profile that owns this in-memory session. */
	readonly profileId: string;
	readonly tempDir: string;
	/** Negotiated at session creation; may be updated by the software-fallback restart. */
	decision: PlaybackDecision;
	readonly inputPath: string;
	readonly mode: PlaybackMode;
	operationId?: string | undefined;
	readonly createdAt: number;
	/** Bumped on every FFmpeg process (re)start inside this session. */
	generation: number;
	/** Current FFmpeg process; null before the first start and between restarts. Stays attached after a normal EOF exit. */
	process: Subprocess | null;
	startTime: number;
	/** Last client contact (heartbeat/playlist/segment/seek) — independent of process liveness. */
	lastActivity: number;
	/** Playback position in seconds from the latest heartbeat that reported one. */
	lastPositionSeconds?: number | null | undefined;
	/** Pause state from the latest heartbeat that reported one. */
	lastPaused?: boolean | null | undefined;
	state: SessionLifecycleState;
	/** Source duration in ms (from ingest), denominator of the encode percent. */
	durationMs: number | null;
	/** Latest ffmpeg stats-line position, updated by the transcode progress monitor. */
	transcodePositionMs: number | null;
	/** Encode position relative to `durationMs`; null when the duration is unknown. */
	transcodePercent: number | null;
	/** ffmpeg-reported encode speed (e.g. "4.2x"). */
	transcodeSpeed: string | null;
}
