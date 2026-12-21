import type { PluginStreamMode, StreamInitCandidate } from "@reelvault/sdk/plugin";

import type { PlaybackSessionInput } from "@/modules/streaming/streaming.types";
import { assertHookChangesAllowed, hookCandidateInvalid, PLUGIN_HOOK_NAMES, pluginHookBus } from "@/system/extensions/plugin.hooks";

/** The playback selection a session starts from: the file, the decision and the tracks the decision picked. */
export interface StreamInitSelection {
	file: { id: string; audioStreams: ReadonlyArray<{ index: number }>; subtitles: ReadonlyArray<{ id: string }> };
	decision: { mode: PluginStreamMode; videoBitrateKbps?: number | undefined };
	audioStream?: { index: number } | undefined;
	subtitle?: { id: string } | undefined;
}

/** The tracks a media file offers: the global stream indexes of its audio streams and the ids of its subtitles. */
export interface StreamInitTracks {
	readonly audioStreamIndexes: readonly number[];
	readonly subtitleIds: readonly string[];
}

/** The decision values a re-run session ended with, compared against what the plugin chose. */
export interface AppliedStreamInit {
	mode: string;
	audioStreamIndex: number | null;
	subtitleId: string | null;
	videoBitrateKbps?: number | undefined;
}

const HOOK = PLUGIN_HOOK_NAMES.streamInit;
const MUTABLE_FIELDS = ["mode", "maxBitrate", "audioStreamIndex", "subtitleId"] as const;
const MODES: ReadonlySet<PluginStreamMode> = new Set<PluginStreamMode>(["direct-stream", "transcode"]);

/** A bitrate change must lower the cap, or set one where the client sent none. */
function isAllowedBitrateChange(original: number | null, candidate: number | null): boolean {
	if (candidate === null) return false;
	if (!(Number.isFinite(candidate) && candidate > 0)) return false;

	return original === null || candidate < original;
}

/**
 * Runs `beforeStreamInit` for a playback decision and returns the candidate it leaves, after checking every change:
 * the mode may only move toward `transcode`, the bitrate may only be lowered (or set when there was none), the audio
 * track must be one of the file's audio streams, and the subtitle must be one of its subtitles or off.
 */
export async function runBeforeStreamInit(original: StreamInitCandidate, tracks: StreamInitTracks): Promise<StreamInitCandidate> {
	// No handler can change the candidate, so the changed-track validation below cannot apply.
	if (!pluginHookBus.hasHandlers(HOOK)) return original;
	const candidate = await pluginHookBus.run(HOOK, original);
	assertHookChangesAllowed(HOOK, original, candidate, MUTABLE_FIELDS);

	if (!MODES.has(candidate.mode)) throw hookCandidateInvalid(HOOK, "mode");
	if (original.mode === "transcode" && candidate.mode === "direct-stream") throw hookCandidateInvalid(HOOK, "mode");

	if (candidate.maxBitrate !== original.maxBitrate && !isAllowedBitrateChange(original.maxBitrate, candidate.maxBitrate)) {
		throw hookCandidateInvalid(HOOK, "maxBitrate");
	}

	if (candidate.audioStreamIndex !== original.audioStreamIndex) {
		const allowed = candidate.audioStreamIndex !== null && tracks.audioStreamIndexes.includes(candidate.audioStreamIndex);
		if (!allowed) throw hookCandidateInvalid(HOOK, "audioStreamIndex");
	}

	if (candidate.subtitleId !== original.subtitleId && candidate.subtitleId !== null && !tracks.subtitleIds.includes(candidate.subtitleId))
		throw hookCandidateInvalid(HOOK, "subtitleId");

	return candidate;
}

/** Whether a candidate changes any value the playback decision depends on. */
export function hasStreamInitChanges(original: StreamInitCandidate, candidate: StreamInitCandidate): boolean {
	return (
		original.mode !== candidate.mode ||
		original.maxBitrate !== candidate.maxBitrate ||
		original.audioStreamIndex !== candidate.audioStreamIndex ||
		original.subtitleId !== candidate.subtitleId
	);
}

/**
 * Checks that the re-decided session carries the values the plugin chose, so a change the decision dropped is refused
 * instead of silently ignored.
 */
export function assertStreamInitApplied(candidate: StreamInitCandidate, applied: AppliedStreamInit): void {
	if (candidate.mode === "transcode" && applied.mode !== "transcode") throw hookCandidateInvalid(HOOK, "mode");
	if (applied.audioStreamIndex !== candidate.audioStreamIndex) throw hookCandidateInvalid(HOOK, "audioStreamIndex");
	if (applied.subtitleId !== candidate.subtitleId) throw hookCandidateInvalid(HOOK, "subtitleId");
	if (candidate.maxBitrate !== null && applied.videoBitrateKbps !== undefined && applied.videoBitrateKbps > candidate.maxBitrate) {
		throw hookCandidateInvalid(HOOK, "maxBitrate");
	}
}

/**
 * Runs `beforeStreamInit` on the selection a session starts with. A changed candidate is applied by selecting again
 * (`reselect`) with the plugin's bitrate, audio track and subtitle as the request, and with a forced transcode when it
 * asks for one. Returns the selection and the request the session is created from.
 */
export async function applyBeforeStreamInit<S extends StreamInitSelection>(
	initial: S,
	request: { profileId: string; input: PlaybackSessionInput },
	reselect: (input: PlaybackSessionInput, options: { forceTranscode: boolean }) => Promise<S>,
): Promise<{ selected: S; input: PlaybackSessionInput }> {
	// No handler can change the candidate: skip building the original and the track lists it is validated against.
	if (!pluginHookBus.hasHandlers(HOOK)) return { selected: initial, input: request.input };
	const requestedBitrate = request.input.maxBitrate;
	const original: StreamInitCandidate = {
		profileId: request.profileId,
		mediaFileId: initial.file.id,
		mode: initial.decision.mode,
		maxBitrate: requestedBitrate !== undefined && requestedBitrate > 0 ? requestedBitrate : null,
		audioStreamIndex: initial.audioStream?.index ?? null,
		subtitleId: initial.subtitle?.id ?? null,
	};
	const tracks = {
		audioStreamIndexes: initial.file.audioStreams.map((stream) => stream.index),
		subtitleIds: initial.file.subtitles.map((subtitle) => subtitle.id),
	};
	const candidate = await runBeforeStreamInit(original, tracks);
	if (!hasStreamInitChanges(original, candidate)) return { selected: initial, input: request.input };

	const input: PlaybackSessionInput = { ...request.input };
	if (candidate.maxBitrate !== original.maxBitrate) input.maxBitrate = candidate.maxBitrate ?? undefined;
	if (candidate.audioStreamIndex !== original.audioStreamIndex) input.audioStreamIndex = candidate.audioStreamIndex ?? undefined;
	if (candidate.subtitleId !== original.subtitleId) input.subtitleId = candidate.subtitleId;

	const selected = await reselect(input, { forceTranscode: candidate.mode === "transcode" });
	assertStreamInitApplied(candidate, {
		mode: selected.decision.mode,
		audioStreamIndex: selected.audioStream?.index ?? null,
		subtitleId: selected.subtitle?.id ?? null,
		videoBitrateKbps: selected.decision.videoBitrateKbps,
	});

	return { selected, input };
}
