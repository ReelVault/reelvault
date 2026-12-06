import type { ClientCapabilities } from "@reelvault/sdk/common";
import { resolveToneMapConfig } from "@/integrations/ffmpeg/ffmpeg.capabilities";
import type {
	AudioStream,
	MediaFileInfo,
	PlaybackPreferencesInput,
	PlaybackSessionInput,
	Subtitle,
} from "@/modules/streaming/streaming.types";
import { selectDefaultOrFirstStream } from "@/modules/streaming/utils/stream-selection.utils";
import { DomainError } from "@/utils/domain.errors";
import { isNullish } from "@/utils/type.utils";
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

/**
 * Profile choices that narrow what the client may receive. `toneMapToSdr` hides the client's HDR render paths,
 * so HDR sources transcode and tone-map. A non-zero `maxStreamingBitrateKbps` caps the requested bitrate; the
 * playback decision still applies the server limit and remuxes when the source already fits.
 */
function applyProfileLimits(capabilities: ClientCapabilities, preferences: SessionSelectionInput["preferences"]): ClientCapabilities {
	const limited: ClientCapabilities = { ...capabilities };
	if (preferences?.hdrMode === "toneMapToSdr") limited.hdrTransfers = [];

	const profileCap = preferences?.maxStreamingBitrateKbps ?? 0;
	if (profileCap > 0) {
		const clientCap = capabilities.maxBitrate && capabilities.maxBitrate > 0 ? capabilities.maxBitrate : profileCap;
		limited.maxBitrate = Math.min(clientCap, profileCap);
	}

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

export function resolveSessionSelection(input: SessionSelectionInput): PlaybackSelection {
	const { file, preferences, capabilitiesQuery, capabilities, smartSelectionEnabled } = input;
	assertTracksAvailable(file, capabilitiesQuery);

	const playbackPreferences = resolvePlaybackPreferences(preferences, capabilitiesQuery, input.perTitlePreferences);
	const videoStream = selectDefaultOrFirstStream(file.videoStreams);
	const videoCodec = videoStream?.codecName ?? null;
	const audioStream = selectPreferredAudioStream(file.audioStreams, playbackPreferences.audioLanguage, capabilitiesQuery.audioStreamIndex, {
		clientAudioCodecs: capabilities.audioCodecs,
		smartSelectionEnabled,
	});
	// A title with active progress reopens on its remembered audio track; the
	// explicit request index (manual in-session switch) still wins above it.
	let resumeAudioStream: (typeof file.audioStreams)[number] | undefined;
	if (capabilitiesQuery.audioStreamIndex === undefined && input.hasActiveProgress && !isNullish(input.savedAudioStreamIndex)) {
		resumeAudioStream = file.audioStreams.find((stream) => stream.index === input.savedAudioStreamIndex);
	}
	const effectiveAudioStream = resumeAudioStream ?? audioStream;
	const subtitleSelection = selectPreferredSubtitle(file.subtitles, {
		...playbackPreferences,
		audioLanguage: effectiveAudioStream?.language ?? null,
	});
	// A saved per-title choice beats the global default, but only while the title
	// is in "continue watching": null means the user turned subtitles off for this
	// title, an id pins that exact subtitle.
	let subtitle = subtitleSelection;
	let effectivePreferences = playbackPreferences;
	const savedSubtitleId = input.hasActiveProgress ? input.savedSubtitleId : undefined;
	if (savedSubtitleId === null) {
		effectivePreferences = { ...playbackPreferences, subtitlesEnabled: false };
		subtitle = undefined;
	} else if (typeof savedSubtitleId === "string") {
		const saved = file.subtitles.find((s) => s.id === savedSubtitleId);
		if (saved) {
			effectivePreferences = { ...playbackPreferences, subtitlesEnabled: true };
			subtitle = saved;
		}
	}
	// An in-session switch pins one track (or turns subtitles off) above every
	// language preference and saved choice. Its id was validated at entry.
	if (capabilitiesQuery.subtitleId === null) {
		effectivePreferences = { ...effectivePreferences, subtitlesEnabled: false };
		subtitle = undefined;
	} else if (typeof capabilitiesQuery.subtitleId === "string") {
		effectivePreferences = { ...effectivePreferences, subtitlesEnabled: true };
		subtitle = file.subtitles.find((s) => s.id === capabilitiesQuery.subtitleId);
	}

	const decisionInfo: MediaFileInfo = {
		videoCodec,
		// The decision must describe the track that will actually be mapped — a
		// resumed/saved audio track can differ from the smart-selected one.
		audioCodec: effectiveAudioStream?.codecName ?? null,
		audioChannels: effectiveAudioStream?.channels,
		bitRate: file.bitRate,
		videoProfile: videoStream?.profile ?? null,
		videoPixelFormat: videoStream?.pixelFormat ?? null,
		videoColorTransfer: videoStream?.colorTransfer ?? null,
		doviProfile: videoStream?.doviProfile ?? null,
		formatName: file.formatName,
		durationSeconds: file.duration,
		sourceFps: videoStream?.frameRate ? Number(videoStream.frameRate) : null,
	};
	const decisionCapabilities = applyProfileLimits(capabilities, preferences);
	const qualityProfile = resolveQualityProfile(capabilitiesQuery.network ?? "wan");
	const decision = decidePlaybackMode(decisionInfo, decisionCapabilities, effectiveAudioStream?.index, {
		toneMapAvailable: resolveToneMapConfig().method !== "none",
		// A profile-level SDR preference is a force too: it hides the client's HDR paths.
		forceSdr: capabilitiesQuery.forceSdr === true || preferences?.hdrMode === "toneMapToSdr",
		videoStreamIndex: videoStream?.index,
		qualityProfile,
		forceTranscode: input.forceTranscode,
	});

	return { videoCodec, audioStream: effectiveAudioStream, subtitle, decision, playbackPreferences: effectivePreferences };
}
