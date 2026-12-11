import type { PlaybackDiagnostics, TranscodeProgressResponse } from "@reelvault/sdk/common";
import { serverConfig } from "@/config/server/server.config";
import type { AudioFilterReason } from "@/integrations/ffmpeg/args/ffmpeg.transcode-args";
import { calculateBufferProgress } from "@/modules/streaming/buffer/hls-buffer.utils";
import { defaultFindForStreamingDuration, defaultRequireSession } from "@/modules/streaming/contracts.utils";
import type { HdrStatus } from "@/modules/streaming/decisions/playback-decision.resolver";
import { streamingManager as streamingRuntimeService } from "@/modules/streaming/runtime/streaming.manager";
import type { HlsBufferAnalysis, RequireSession } from "@/modules/streaming/streaming.types";
import { selectDefaultOrFirstStream } from "@/modules/streaming/utils/stream-selection.utils";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { assertFound } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { selectTargetAudioStream } from "./audio-selection.utils";

export interface DiagnosticsMediaFile {
	id: string;
	fileName?: string | null | undefined;
	formatName?: string | null | undefined;
	size?: number | null | undefined;
	duration?: number | null | undefined;
	bitRate?: number | null | undefined;
	videoStreams?:
		| Array<{
				index: number;
				isDefault: boolean;
				codecName?: string | null | undefined;
				profile?: string | null | undefined;
				width?: number | null | undefined;
				height?: number | null | undefined;
				frameRate?: string | null | undefined;
				pixelFormat?: string | null | undefined;
				colorRange?: string | null | undefined;
		  }>
		| undefined;
	audioStreams?:
		| Array<{
				index: number;
				isDefault: boolean;
				codecName?: string | null | undefined;
				channels?: number | null | undefined;
				channelLayout?: string | null | undefined;
				language?: string | null | undefined;
				title?: string | null | undefined;
				bitRate?: number | null | undefined;
		  }>
		| undefined;
}

export type DiagnosticsWithColorRange = PlaybackDiagnostics & {
	source: PlaybackDiagnostics["source"] & { colorRange: string | null };
	session:
		| (NonNullable<PlaybackDiagnostics["session"]> & {
				hdrStatus: HdrStatus;
				audioFilters: string;
				audioFilterReason: AudioFilterReason;
		  })
		| null;
};

export interface ServiceDependencies {
	requireSession: RequireSession;
	findForStreamingDiagnostics: (fileId: string) => Promise<DiagnosticsMediaFile | null | undefined>;
	findForStreamingDuration: (fileId: string) => Promise<{ duration: number | null } | undefined>;
	getBuffer: (sessionId: string) => Promise<HlsBufferAnalysis | null>;
	getSessionDiagnostics: (sessionId: string) => ReturnType<typeof streamingRuntimeService.getDiagnostics>;
	isSessionActive: (sessionId: string) => boolean;
	segmentDurationSeconds: number;
}

type BufferState = "completed" | "transcoding" | "pending";

interface BufferProgress {
	state: BufferState;
	active: boolean;
	transcodedSeconds: number;
	transcodedUntil: number;
	remainingSeconds: number | null;
	progressPercent: number | null;
}

function resolveBufferState(complete: boolean, active: boolean): BufferState {
	if (complete) return "completed";

	return active ? "transcoding" : "pending";
}

function round2(value: number): number {
	return Number(value.toFixed(2));
}

/** Shared state + progress projection for the diagnostics and transcode-progress responses. */
function toBufferProgress(analysis: HlsBufferAnalysis, active: boolean, duration: number | null): BufferProgress {
	const transcodedUntil = round2(analysis.bufferedUntil);

	return {
		state: resolveBufferState(analysis.complete, active),
		active,
		transcodedSeconds: round2(analysis.bufferedSeconds),
		transcodedUntil,
		remainingSeconds: duration === null ? null : Math.max(0, round2(duration - transcodedUntil)),
		progressPercent: calculateBufferProgress(transcodedUntil, duration),
	};
}

const defaultDependencies: ServiceDependencies = {
	requireSession: defaultRequireSession,
	findForStreamingDiagnostics: (fileId) => mediaRepository.findForStreamingDiagnostics(fileId),
	findForStreamingDuration: defaultFindForStreamingDuration,
	getBuffer: async (sessionId) => await streamingRuntimeService.getBuffer(sessionId).catch(() => null),
	getSessionDiagnostics: (sessionId) => streamingRuntimeService.getDiagnostics(sessionId),
	isSessionActive: (sessionId) => streamingRuntimeService.isSessionActive(sessionId),
	segmentDurationSeconds: serverConfig.stream.hlsSegmentDurationSeconds,
};

type SessionDiagnostics = ReturnType<ServiceDependencies["getSessionDiagnostics"]>;

function sourceDiagnostics(file: DiagnosticsMediaFile, selectedAudioIndex: number | null | undefined) {
	const defaultVideoStream = selectDefaultOrFirstStream(file.videoStreams ?? []);
	const targetAudioStream = selectTargetAudioStream(file.audioStreams ?? [], selectedAudioIndex);

	return {
		container: file.formatName ?? file.fileName?.split(".").pop() ?? null,
		sizeBytes: file.size ?? null,
		duration: file.duration ?? null,
		bitrateKbps: file.bitRate ? Math.round(file.bitRate / 1000) : null,
		...videoSourceFields(defaultVideoStream),
		...audioSourceFields(targetAudioStream),
	};
}

/** The video fields of the source diagnostics. */
function videoSourceFields(stream: DiagnosticsMediaFile["videoStreams"] extends Array<infer T> | undefined ? T | undefined : never) {
	return {
		videoCodec: stream?.codecName ?? null,
		videoProfile: stream?.profile ?? null,
		width: stream?.width ?? null,
		height: stream?.height ?? null,
		aspectRatio: stream ? `${stream.width ?? "?"}:${stream.height ?? "?"}` : null,
		frameRate: stream?.frameRate ?? null,
		pixelFormat: stream?.pixelFormat ?? null,
		colorRange: stream?.colorRange ?? null,
	};
}

/** The audio fields of the source diagnostics. */
function audioSourceFields(stream: DiagnosticsMediaFile["audioStreams"] extends Array<infer T> | undefined ? T | undefined : never) {
	return {
		audioStreamIndex: stream?.index ?? null,
		audioCodec: stream?.codecName ?? null,
		audioChannels: stream?.channels ?? null,
		audioChannelLayout: stream?.channelLayout ?? null,
		audioLanguage: stream?.language ?? null,
		audioTitle: stream?.title ?? null,
		audioBitrateKbps: stream?.bitRate ? Math.round(stream.bitRate / 1000) : null,
	};
}

function sessionDiagnostics(sessionDiag: SessionDiagnostics) {
	if (!sessionDiag) return null;

	return {
		...(sessionDiag.operationId ? { operationId: sessionDiag.operationId } : {}),
		mode: sessionDiag.mode,
		videoTranscode: sessionDiag.videoTranscode,
		audioTranscode: sessionDiag.audioTranscode,
		videoEncoder: sessionDiag.videoEncoder,
		audioEncoder: sessionDiag.audioEncoder,
		targetVideoBitrateKbps: sessionDiag.targetVideoBitrateKbps,
		hwaccel: sessionDiag.hwaccel,
		tonemapped: sessionDiag.tonemapped,
		toneMapMethod: sessionDiag.toneMapMethod,
		hdrStatus: sessionDiag.hdrStatus,
		audioFilters: sessionDiag.audioFilters,
		audioFilterReason: sessionDiag.audioFilterReason,
		reasons: sessionDiag.reasons,
		startTime: sessionDiag.startTime,
		startedAt: sessionDiag.startedAt,
		lastActivityAt: sessionDiag.lastActivityAt,
		processId: sessionDiag.processId,
		processExitCode: sessionDiag.processExitCode,
		encodePositionSeconds: sessionDiag.encodePositionSeconds,
		encodePercent: sessionDiag.encodePercent,
		encodeSpeed: sessionDiag.encodeSpeed,
	};
}

function bufferDiagnostics(
	bufferAnalysis: HlsBufferAnalysis | null,
	bufferProgress: BufferProgress | null,
	segmentDurationSeconds: ServiceDependencies["segmentDurationSeconds"],
) {
	if (!(bufferAnalysis && bufferProgress)) return null;

	return {
		state: bufferProgress.state,
		active: bufferProgress.active,
		bufferedSeconds: bufferProgress.transcodedSeconds,
		bufferedUntil: bufferProgress.transcodedUntil,
		segments: bufferAnalysis.segments.length,
		segmentDuration: segmentDurationSeconds,
		progressPercent: bufferProgress.progressPercent,
	};
}

export class DiagnosticsService {
	readonly serviceName = "DiagnosticsService";
	readonly logger = createLogger("DiagnosticsService");

	private readonly dependencies: ServiceDependencies;

	constructor(dependencies: ServiceDependencies = defaultDependencies) {
		this.dependencies = dependencies;
	}

	async getDiagnostics(sessionId: string): Promise<DiagnosticsWithColorRange> {
		const { requireSession, findForStreamingDiagnostics, getBuffer, getSessionDiagnostics, isSessionActive, segmentDurationSeconds } =
			this.dependencies;
		const access = requireSession(sessionId);
		const [file, bufferAnalysis] = await Promise.all([findForStreamingDiagnostics(access.mediaFileId), getBuffer(sessionId)]);
		assertFound(file, "MediaFile", access.mediaFileId);

		const sessionDiag = getSessionDiagnostics(sessionId);
		let bufferProgress: ReturnType<typeof toBufferProgress> | null = null;
		if (bufferAnalysis) {
			bufferProgress = toBufferProgress(bufferAnalysis, isSessionActive(sessionId), file.duration ?? null);
		}

		return {
			mediaFileId: file.id,
			source: sourceDiagnostics(file, sessionDiag?.audioStreamIndex),
			session: sessionDiagnostics(sessionDiag),
			buffer: bufferDiagnostics(bufferAnalysis, bufferProgress, segmentDurationSeconds),
		};
	}

	async getTranscodeProgress(sessionId: string): Promise<TranscodeProgressResponse> {
		const { requireSession, findForStreamingDuration, getBuffer, isSessionActive, segmentDurationSeconds } = this.dependencies;
		const access = requireSession(sessionId);
		const [file, buffer] = await Promise.all([findForStreamingDuration(access.mediaFileId), getBuffer(sessionId)]);
		// No playlist means no progress (the same zeros as analyzing a missing playlist).
		const analysis: HlsBufferAnalysis = buffer ?? { complete: false, segments: [], ranges: [], bufferedSeconds: 0, bufferedUntil: 0 };
		const active = isSessionActive(sessionId);
		const duration = file?.duration ?? null;
		const progress = toBufferProgress(analysis, active, duration);

		return {
			sessionId,
			mediaFileId: access.mediaFileId,
			state: progress.state,
			active: progress.active,
			segmentDuration: segmentDurationSeconds,
			segments: analysis.segments.length,
			transcodedSeconds: progress.transcodedSeconds,
			transcodedUntil: progress.transcodedUntil,
			duration,
			remainingSeconds: progress.remainingSeconds,
			progressPercent: progress.progressPercent,
			ranges: analysis.ranges,
		};
	}
}

export const diagnosticsService = new DiagnosticsService();
