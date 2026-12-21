import type { ClientCapabilities } from "@reelvault/sdk/common";

import { resolveToneMapConfig } from "@/integrations/ffmpeg/capabilities/ffmpeg.capabilities";
import type {
	AudioStream,
	MediaFileInfo,
	PlaybackPreferencesInput,
	PlaybackSessionInput,
	Subtitle,
} from "@/modules/streaming/streaming.types";
import { selectDefaultOrFirstStream } from "@/modules/streaming/utils/stream-selection.utils";
import { DomainError } from "@/utils/errors/domain.errors";

import { decidePlaybackMode, type StreamingDecision } from "./playback-decision.resolver";
import { resolveQualityProfile } from "./quality-profile.resolver";
import { resolvePlaybackPreferences, selectPreferredAudioStream, selectPreferredSubtitle } from "./stream-preferences.resolver";

export interface SessionSelectionInput {
	file: {
		duration: number | null;
		bitRate?: number | null | undefined;
		formatName?: string | null | undefined;
		videoStreams: ReadonlyArray<{
			index: number;
			bitRate?: number | null | undefined;
			isDefault: boolean;
			codecName: string | null;
			profile?: string | null | undefined;
			pixelFormat?: string | null | undefined;
			frameRate?: string | null | undefined;
			colorTransfer?: string | null | undefined;
			doviProfile?: number | null | undefined;
		}>;
		audioStreams: ReadonlyArray<AudioStream & { channels?: number }>;
		subtitles: readonly Subtitle[];
	};
	preferences:
		| (PlaybackPreferencesInput & {
				hdrMode?: "auto" | "toneMapToSdr" | undefined;
				maxStreamingBitrateKbps?: number | undefined;
				continueWatchingMinutes?: number;
		  })
		| null
		| undefined;
	/** Per-title languages persisted in profile_stream_prefs — above profile prefs, below request overrides. */
	perTitlePreferences?: { audioLanguage?: string | null; subtitleLanguage?: string | null } | null;
	capabilitiesQuery: PlaybackSessionInput;
	capabilities: ClientCapabilities;
	smartSelectionEnabled: boolean;
	/** Remembered audio track of this file's progress — only honoured while the progress is active. */
	savedAudioStreamIndex?: number | null | undefined;
	/** Per-title preference persisted in playback progress: string = subtitle id, null = subtitles off, undefined = no saved choice. */
	savedSubtitleId?: string | null | undefined;
	/** The file's progress qualifies as "continue watching" (past the profile threshold, not completed). */
	hasActiveProgress?: boolean;
	/** Any file of this title/series has active progress — unlocks per-title remembered languages. */
	hasActiveTitleProgress?: boolean;
	/** A plugin chose the transcode mode for this session: the video is re-encoded even when it could be copied. */
	forceTranscode?: boolean | undefined;
}

export interface PlaybackSelection {
	videoCodec: string | null;
	audioStream: (AudioStream & { channels?: number }) | undefined;
	subtitle: Subtitle | undefined;
	decision: StreamingDecision;
	playbackPreferences: ReturnType<typeof resolvePlaybackPreferences>;
}

type FileVideoStream = SessionSelectionInput["file"]["videoStreams"][number];
type FileAudioStream = SessionSelectionInput["file"]["audioStreams"][number];

/** A pinned subtitle choice: the user turned subtitles off, or one exact track is chosen. */
type SubtitlePin = { kind: "off" } | { kind: "track"; subtitle: Subtitle | undefined };

export function resolveSessionSelection(input: SessionSelectionInput): PlaybackSelection {
	const { file, capabilitiesQuery } = input;
	assertTracksAvailable(file, capabilitiesQuery);

	const playbackPreferences = resolvePlaybackPreferences(input.preferences, capabilitiesQuery, input.perTitlePreferences);
	const videoStream = selectDefaultOrFirstStream(file.videoStreams);
	const videoCodec = videoStream?.codecName ?? null;
	const audioStream = selectPreferredAudioStream(file.audioStreams, playbackPreferences.audioLanguage, capabilitiesQuery.audioStreamIndex, {
		clientAudioCodecs: input.capabilities.audioCodecs,
		smartSelectionEnabled: input.smartSelectionEnabled,
	});
	// A title with active progress reopens on its remembered track; an explicit
	// request index (manual in-session switch) still wins, and find() ignores a
	// nullish saved index.
	let rememberedAudio: FileAudioStream | undefined;
	if (input.hasActiveProgress && capabilitiesQuery.audioStreamIndex === undefined) {
		rememberedAudio = file.audioStreams.find((stream) => stream.index === input.savedAudioStreamIndex);
	}
	const effectiveAudioStream = rememberedAudio ?? audioStream;

	const pin = pinnedSubtitle(input);
	let subtitle = selectPreferredSubtitle(file.subtitles, {
		...playbackPreferences,
		audioLanguage: effectiveAudioStream?.language ?? null,
	});
	let effectivePreferences = playbackPreferences;
	if (pin !== undefined) {
		effectivePreferences = { ...playbackPreferences, subtitlesEnabled: pin.kind === "track" };
		if (pin.kind === "off") subtitle = undefined;
		else subtitle = pin.subtitle;
	}

	return {
		videoCodec,
		audioStream: effectiveAudioStream,
		subtitle,
		decision: resolveDecision(input, videoStream, effectiveAudioStream, videoCodec),
		playbackPreferences: effectivePreferences,
	};
}

/**
 * The pinned choice, if any: an in-session switch wins over the remembered
 * per-title choice, which only applies while progress is active. A remembered
 * id that no longer exists leaves the language selection in place.
 */
function pinnedSubtitle(input: SessionSelectionInput): SubtitlePin | undefined {
	const requested = input.capabilitiesQuery.subtitleId;
	if (requested === null) return { kind: "off" };
	if (typeof requested === "string") return { kind: "track", subtitle: findSubtitle(input.file, requested) };

	if (!input.hasActiveProgress) return undefined;
	const saved = input.savedSubtitleId;
	if (saved === null) return { kind: "off" };
	if (typeof saved !== "string") return undefined;
	const subtitle = findSubtitle(input.file, saved);

	return subtitle === undefined ? undefined : { kind: "track", subtitle };
}

function findSubtitle(file: SessionSelectionInput["file"], id: string): Subtitle | undefined {
	return file.subtitles.find((subtitle) => subtitle.id === id);
}

/**
 * The bitrate of the streams that will actually be mapped, when every one of
 * them was probed with a positive rate. A partial sum understates the file, so
 * an undisclosed stream leaves the rate unknown instead of guessing under a cap.
 */
function selectedStreamsBitRate(videoStream: FileVideoStream | undefined, audioStream: FileAudioStream | undefined): number | undefined {
	const streams = [videoStream, audioStream].filter((stream) => stream !== undefined);
	if (streams.length === 0) return undefined;

	let total = 0;
	for (const stream of streams) {
		const bitRate = stream.bitRate;
		if (bitRate === null || bitRate === undefined || bitRate <= 0) return undefined;

		total += bitRate;
	}

	return total;
}

/** The decision's view of the file: the streams that will actually be mapped. */
function toMediaFileInfo(
	file: SessionSelectionInput["file"],
	videoStream: FileVideoStream | undefined,
	audioStream: FileAudioStream | undefined,
	videoCodec: string | null,
): MediaFileInfo {
	return {
		videoCodec,
		hasVideoStream: videoStream !== undefined,
		// A resumed/saved audio track can differ from the smart-selected one.
		audioCodec: audioStream?.codecName ?? null,
		audioChannels: audioStream?.channels,
		audioStartOffsetSeconds: audioStream?.startOffsetSeconds,
		// Files probed without a container rate still carry per-stream rates;
		// their sum stands in only when every mapped stream disclosed one.
		bitRate: file.bitRate ?? selectedStreamsBitRate(videoStream, audioStream),
		videoProfile: videoStream?.profile,
		videoPixelFormat: videoStream?.pixelFormat,
		videoColorTransfer: videoStream?.colorTransfer,
		doviProfile: videoStream?.doviProfile,
		formatName: file.formatName,
		durationSeconds: file.duration,
		sourceFps: videoStream?.frameRate ? Number(videoStream.frameRate) : null,
	};
}

function resolveDecision(
	input: SessionSelectionInput,
	videoStream: FileVideoStream | undefined,
	audioStream: FileAudioStream | undefined,
	videoCodec: string | null,
): StreamingDecision {
	const decisionInfo = toMediaFileInfo(input.file, videoStream, audioStream, videoCodec);
	const qualityProfile = resolveQualityProfile(input.capabilitiesQuery.network ?? "wan");

	return decidePlaybackMode(decisionInfo, applyProfileLimits(input.capabilities, input.preferences), audioStream?.index, {
		toneMapAvailable: resolveToneMapConfig().method !== "none",
		// A profile-level SDR preference is a force too: it hides the client's HDR paths.
		forceSdr: input.capabilitiesQuery.forceSdr === true || input.preferences?.hdrMode === "toneMapToSdr",
		videoStreamIndex: videoStream?.index,
		qualityProfile,
		forceTranscode: input.forceTranscode,
	});
}

/**
 * Profile choices that narrow what the client may receive. `toneMapToSdr` hides the client's HDR render paths,
 * so HDR sources transcode and tone-map. A non-zero `maxStreamingBitrateKbps` caps the requested bitrate; the
 * playback decision still applies the server limit and remuxes when the source already fits.
 */
function applyProfileLimits(capabilities: ClientCapabilities, preferences: SessionSelectionInput["preferences"]): ClientCapabilities {
	const limited: ClientCapabilities = { ...capabilities };
	if (preferences?.hdrMode === "toneMapToSdr") limited.hdrTransfers = [];

	const profileCap = preferences?.maxStreamingBitrateKbps ?? 0;
	if (profileCap <= 0) return limited;

	// A missing, zero or nonsensical client cap defers to the profile cap.
	limited.maxBitrate = Math.min(Math.max(capabilities.maxBitrate ?? 0, 0) || profileCap, profileCap);

	return limited;
}

/** An explicit audio index or subtitle id must belong to this file, or the switch is a stable 400. */
function assertTracksAvailable(file: SessionSelectionInput["file"], query: PlaybackSessionInput): void {
	if (query.audioStreamIndex !== undefined && !file.audioStreams.some((stream) => stream.index === query.audioStreamIndex)) {
		throw new DomainError("validation", "Audio track is not part of this media file", {
			code: "stream.track_unsupported",
			params: { kind: "audio", id: query.audioStreamIndex },
		});
	}
	if (query.subtitleId === undefined || query.subtitleId === null) return;

	if (!file.subtitles.some((subtitle) => subtitle.id === query.subtitleId)) {
		throw new DomainError("validation", "Subtitle track is not part of this media file", {
			code: "stream.track_unsupported",
			params: { kind: "subtitle", id: query.subtitleId },
		});
	}
}
