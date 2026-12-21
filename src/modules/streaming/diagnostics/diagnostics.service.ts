import type { PlaybackDiagnostics, TranscodeProgressResponse } from "@reelvault/sdk/common";

import { bootConfig } from "@/config/server/boot.config";
import type { AudioFilterReason } from "@/integrations/ffmpeg/args/ffmpeg.transcode-args";
import { type BufferProgress, buildTranscodeProgressResponse, toBufferProgress } from "@/modules/streaming/buffer/hls-buffer.utils";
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

const defaultDependencies: ServiceDependencies = {
	requireSession: defaultRequireSession,
	findForStreamingDiagnostics: (fileId) => mediaRepository.findForStreamingDiagnostics(fileId),
	findForStreamingDuration: defaultFindForStreamingDuration,
	getBuffer: async (sessionId) => await streamingRuntimeService.getBuffer(sessionId).catch(() => null),
	getSessionDiagnostics: (sessionId) => streamingRuntimeService.getDiagnostics(sessionId),
	isSessionActive: (sessionId) => streamingRuntimeService.isSessionActive(sessionId),
	segmentDurationSeconds: bootConfig.stream.hlsSegmentDurationSeconds,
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

/** The two `GET /playback-sessions/:id` fragments, built from one file read and one playlist analysis. */
export interface DiagnosticsWithTranscode {
	diagnostics: DiagnosticsWithColorRange;
	transcode: TranscodeProgressResponse;
}

export class DiagnosticsService {
	readonly serviceName = "DiagnosticsService";
	readonly logger = createLogger("DiagnosticsService");

	private readonly dependencies: ServiceDependencies;

	constructor(dependencies: ServiceDependencies = defaultDependencies) {
		this.dependencies = dependencies;
	}

	async getDiagnostics(sessionId: string): Promise<DiagnosticsWithColorRange> {
		const { getSessionDiagnostics, isSessionActive, segmentDurationSeconds } = this.dependencies;
		const { file, bufferAnalysis } = await this.loadDiagnosticsSource(sessionId);

		return this.diagnosticsFrom(file, bufferAnalysis, getSessionDiagnostics(sessionId), isSessionActive(sessionId), segmentDurationSeconds);
	}

	async getTranscodeProgress(sessionId: string): Promise<TranscodeProgressResponse> {
		const { requireSession, findForStreamingDuration, getBuffer, isSessionActive, segmentDurationSeconds } = this.dependencies;
		const access = requireSession(sessionId);
		const [file, buffer] = await Promise.all([findForStreamingDuration(access.mediaFileId), getBuffer(sessionId)]);

		return this.transcodeFrom({
			sessionId,
			mediaFileId: access.mediaFileId,
			buffer,
			active: isSessionActive(sessionId),
			duration: file?.duration ?? null,
			segmentDurationSeconds,
		});
	}

	/**
	 * Both fragments of `GET /playback-sessions/:id?include=transcode,diagnostics`
	 * from one file read and one playlist analysis: the diagnostics projection
	 * already carries the duration the transcode progress reports, and both
	 * fragments describe the same buffer.
	 */
	async getDiagnosticsWithTranscode(sessionId: string): Promise<DiagnosticsWithTranscode> {
		const { getSessionDiagnostics, isSessionActive, segmentDurationSeconds } = this.dependencies;
		const { access, file, bufferAnalysis } = await this.loadDiagnosticsSource(sessionId);
		const active = isSessionActive(sessionId);

		return {
			diagnostics: this.diagnosticsFrom(file, bufferAnalysis, getSessionDiagnostics(sessionId), active, segmentDurationSeconds),
			transcode: this.transcodeFrom({
				sessionId,
				mediaFileId: access.mediaFileId,
				buffer: bufferAnalysis,
				active,
				duration: file.duration ?? null,
				segmentDurationSeconds,
			}),
		};
	}

	/** The live session, its file row and the current playlist analysis, read once for one or both fragments. */
	private async loadDiagnosticsSource(sessionId: string) {
		const { requireSession, findForStreamingDiagnostics, getBuffer } = this.dependencies;
		const access = requireSession(sessionId);
		const [file, bufferAnalysis] = await Promise.all([findForStreamingDiagnostics(access.mediaFileId), getBuffer(sessionId)]);
		assertFound(file, "MediaFile", access.mediaFileId);

		return { access, file, bufferAnalysis };
	}

	private diagnosticsFrom(
		file: DiagnosticsMediaFile,
		bufferAnalysis: HlsBufferAnalysis | null,
		sessionDiag: SessionDiagnostics,
		active: boolean,
		segmentDurationSeconds: number,
	): DiagnosticsWithColorRange {
		const bufferProgress = bufferAnalysis ? toBufferProgress(bufferAnalysis, active, file.duration ?? null) : null;

		return {
			mediaFileId: file.id,
			source: sourceDiagnostics(file, sessionDiag?.audioStreamIndex),
			session: sessionDiagnostics(sessionDiag),
			buffer: bufferDiagnostics(bufferAnalysis, bufferProgress, segmentDurationSeconds),
		};
	}

	private transcodeFrom({
		sessionId,
		mediaFileId,
		buffer,
		active,
		duration,
		segmentDurationSeconds,
	}: {
		sessionId: string;
		mediaFileId: string;
		buffer: HlsBufferAnalysis | null;
		active: boolean;
		duration: number | null;
		segmentDurationSeconds: number;
	}): TranscodeProgressResponse {
		// No playlist means no progress (the same zeros as analyzing a missing playlist).
		const analysis: HlsBufferAnalysis = buffer ?? { complete: false, segments: [], ranges: [], bufferedSeconds: 0, bufferedUntil: 0 };

		return buildTranscodeProgressResponse({ sessionId, mediaFileId, analysis, active, duration, segmentDurationSeconds });
	}
}

export const diagnosticsService = new DiagnosticsService();
