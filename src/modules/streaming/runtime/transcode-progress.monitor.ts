import { join } from "node:path";

import type { TranscodeProgressResponse } from "@reelvault/sdk/common";
import type { Subprocess } from "bun";

import { bootConfig } from "@/config/server/boot.config";
import { serverConfig } from "@/config/server/server.config";
import type { FFmpegProgress } from "@/integrations/ffmpeg/args/ffmpeg.builder";
import { realtimeService } from "@/modules/realtime/realtime.service";
import { buildTranscodeProgressResponse } from "@/modules/streaming/buffer/hls-buffer.utils";
import { playlistFileCache } from "@/modules/streaming/playlist/playlist.cache";
import type { HlsBufferAnalysis, StreamingSession } from "@/modules/streaming/streaming.types";
import { PLAYLIST_FILE_NAME } from "@/modules/streaming/utils/segment-name.utils";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { workerOperationRepository } from "@/repositories/workers/worker-operation/worker-operation.repository";
import { MemoryCache } from "@/utils/cache/memory.cache";
import { createLogger } from "@/utils/logging/logger.utils";
import { clamp } from "@/utils/math/math.utils";
import { isNullish } from "@/utils/types/type.utils";

import type { SessionStore } from "./session-state/session.store";

const logger = createLogger("TranscodeProgressMonitor");

/** Stats-line values parsed once by the synchronous gate and consumed by the async write. */
export interface ParsedTranscodeProgress {
	positionMs: number;
	percent: number;
}

/** Mirrors the worker pool's progress-write throttle: one DB write per second per stream. */
const PROGRESS_WRITE_MIN_INTERVAL_MS = 1_000;

export interface TranscodeProgressMonitorDependencies {
	attachStreamOperation(operationId: string): Promise<boolean>;
	updateOperationProgress(operationId: string, percent: number): Promise<void>;
	completeStreamOperation(operationId: string): Promise<void>;
	releaseStreamOperation(operationId: string): Promise<void>;
	sendTranscodeProgress(sessionId: string, payload: TranscodeProgressResponse): void;
}

const defaultDependencies: TranscodeProgressMonitorDependencies = {
	attachStreamOperation: (operationId) => workerOperationRepository.markStreamAttached(operationId),
	updateOperationProgress: (operationId, percent) => workerOperationRepository.updateProgress(operationId, percent),
	completeStreamOperation: (operationId) => workerOperationRepository.completeStreamSlot(operationId),
	releaseStreamOperation: (operationId) => workerOperationRepository.releaseStreamSlot(operationId),
	sendTranscodeProgress: (sessionId, payload) => realtimeService.sendToSession(sessionId, "playback:transcode:progress", payload),
};

/**
 * Turns ffmpeg's stderr stats lines (`time=…`, `speed=…`, already parsed by
 * FFmpegBuilder) into live progress for a streaming session: the session entity
 * carries the position for diagnostics/live-activity, and the `streaming-session`
 * worker operation stays "running" with a real percent until the encode ends —
 * instead of vanishing after the seconds-long stream-init job.
 *
 * The slot accounting (`markStreamAttached` / release / complete) lives in the
 * operation repository and is idempotent, so seek restarts never double-count.
 */
export class TranscodeProgressMonitor {
	private store: SessionStore | null = null;
	/**
	 * The last progress write per session. A session that ends without an EOF
	 * (an error, an abort, a seek restart) never reaches the delete below, so
	 * the state is held in a bounded cache with a time-to-live instead of a map
	 * that grows for the life of the process.
	 */
	private readonly lastWrites = new MemoryCache<{ at: number; percent: number }>({
		ttlMs: PROGRESS_WRITE_MIN_INTERVAL_MS * 4,
		maxSize: 1_000,
		name: "stream.progress-writes",
	});
	/** Sessions that already hold a streaming slot — guards seek/fallback restarts from double-claiming. */
	private readonly attachedSessions = new Set<string>();
	private readonly dependencies: TranscodeProgressMonitorDependencies;

	constructor(dependencies: TranscodeProgressMonitorDependencies = defaultDependencies) {
		this.dependencies = dependencies;
	}

	/** Called once by the streaming service so the monitor can see session entities. */
	attachStore(store: SessionStore): void {
		this.store = store;
	}

	/** A process was attached to the session — take the operation's streaming slot (best-effort). */
	async onProcessAttached(sessionId: string): Promise<void> {
		const session = this.store?.get(sessionId);
		if (!session?.operationId) return;

		// The slot is held for the whole session; a seek/fallback restart must not
		// claim it again. Released on EOF or session teardown below.
		if (this.attachedSessions.has(sessionId)) return;

		this.attachedSessions.add(sessionId);
		try {
			const attached = await this.dependencies.attachStreamOperation(session.operationId);
			if (!attached) {
				// The operation was cancelled while the process was starting — a late
				// attach must not resurrect it, and the in-memory slot claim has no
				// release path once the session is gone.
				this.attachedSessions.delete(sessionId);
			}
		} catch (error) {
			this.attachedSessions.delete(sessionId);
			logger.warn("Could not attach the streaming slot to its operation", { sessionId, operationId: session.operationId, error });
		}
	}

	/**
	 * Synchronous side of a stats line: records the session's live position and,
	 * when its percent is due for an operation write, returns the parsed values
	 * for the async write to consume (the line is parsed once, here). Reading the
	 * same last-write map here lets a caller skip the detached promise on
	 * throttled lines; `writeOperationProgress` still re-checks before writing.
	 */
	shouldWriteProgress(sessionId: string, progress: FFmpegProgress): ParsedTranscodeProgress | false {
		const store = this.store;
		const session = store?.get(sessionId);
		if (!(store && session) || session.state === "ending") return false;

		const positionMs = parseTimeToMs(progress.time);
		if (positionMs === null) return false;

		const percent = this.percentFor(session, positionMs);
		store.setTranscodeProgress(sessionId, { positionMs, percent, speed: progress.speed });
		if (percent === null || !session.operationId) return false;

		if (!this.isWriteDue(sessionId, percent)) return false;

		return { positionMs, percent };
	}

	/** ffmpeg stats line — updates the session entity and (throttled) the operation percent. `parsed` carries the gate's values when the caller already ran it. */
	async onFfmpegProgress(sessionId: string, progress: FFmpegProgress, parsed?: ParsedTranscodeProgress): Promise<void> {
		const gated = parsed ?? this.shouldWriteProgress(sessionId, progress);
		if (!gated) return;

		const session = this.store?.get(sessionId);
		if (!session || session.state === "ending") return;

		await this.writeOperationProgress(session, gated.percent);
	}

	/**
	 * ffmpeg exited. A natural EOF (exit 0, no signal) closes the operation as
	 * completed at 100%; a kill (seek restart, release) leaves the slot with the
	 * session — either a restart re-uses it or the reaper finalizes it. `process`
	 * is the handle that exited: a replaced process must not close the operation
	 * of the one that replaced it.
	 */
	async onFfmpegExit(
		sessionId: string,
		exitCode: number | null,
		signalCode: NodeJS.Signals | number | null,
		process?: Subprocess,
	): Promise<void> {
		const store = this.store;
		const session = store?.get(sessionId);
		if (!(store && session)) return;
		if (process && session.process !== process) return;

		if (exitCode !== 0 || !isNullish(signalCode)) return;

		const operationId = session.operationId;
		this.lastWrites.delete(sessionId);
		this.attachedSessions.delete(sessionId);
		store.setTranscodeProgress(sessionId, {
			positionMs: session.durationMs ?? session.transcodePositionMs ?? 0,
			percent: 100,
			speed: session.transcodeSpeed,
		});
		if (!operationId) return;

		try {
			await this.dependencies.completeStreamOperation(operationId);
		} catch (error) {
			logger.warn("Could not complete the streaming operation on EOF", { sessionId, operationId, error });
		}
	}

	/** Session teardown — drop throttle state and release the slot the process may still hold. */
	async onSessionReleased(sessionId: string, operationId?: string): Promise<void> {
		this.lastWrites.delete(sessionId);
		this.attachedSessions.delete(sessionId);
		if (!operationId) return;

		try {
			await this.dependencies.releaseStreamOperation(operationId);
		} catch (error) {
			logger.warn("Could not release the streaming slot", { sessionId, operationId, error });
		}
	}

	private percentFor(session: StreamingSession, positionMs: number): number | null {
		if (session.durationMs === null || session.durationMs <= 0) return null;

		return clamp(Math.round((positionMs / session.durationMs) * 100), 0, 100);
	}

	/** Same percent means nothing to persist; a changed one is throttled to one write per second — except 100, which must always land. */
	private isWriteDue(sessionId: string, percent: number): boolean {
		const last = this.lastWrites.get(sessionId);
		if (!last) return true;
		if (last.percent === percent) return false;

		return percent === 100 || Date.now() - last.at >= PROGRESS_WRITE_MIN_INTERVAL_MS;
	}

	private async writeOperationProgress(session: StreamingSession, percent: number | null): Promise<void> {
		if (percent === null || !session.operationId) return;

		// Second check: a sibling callback may have claimed the slot between the
		// caller's synchronous check and this write.
		if (!this.isWriteDue(session.id, percent)) return;

		this.lastWrites.set(session.id, { at: Date.now(), percent });
		try {
			await this.dependencies.updateOperationProgress(session.operationId, percent);
		} catch {
			// Progress reporting is best-effort; playback must never depend on it.
		}

		// Same whole-percent boundary as the operation write above: at most one
		// frame per percent change, sent to the playback session's own room.
		// The payload is built from the same buffer analysis, media duration and
		// builder as the REST transcode-progress read, so it matches that body.
		try {
			const payload = await this.buildTranscodeProgress(session);
			this.dependencies.sendTranscodeProgress(session.id, payload);
		} catch (error) {
			logger.warn("Could not send the transcode progress frame", { sessionId: session.id, error });
		}
	}

	/** Mirrors `DiagnosticsService.getTranscodeProgress`: same playlist cache read (path, segment duration, generation) and duration lookup the REST route uses. */
	private async buildTranscodeProgress(session: StreamingSession): Promise<TranscodeProgressResponse> {
		const segmentDurationSeconds = bootConfig.stream.hlsSegmentDurationSeconds;
		const playlistPath = join(serverConfig.paths.transcodes, session.id, PLAYLIST_FILE_NAME);
		const [file, analysis] = await Promise.all([
			mediaRepository.findForStreamingDuration(session.mediaFileId),
			this.readBufferAnalysis(session, playlistPath, segmentDurationSeconds),
		]);

		return buildTranscodeProgressResponse({
			sessionId: session.id,
			mediaFileId: session.mediaFileId,
			analysis,
			active: this.store?.isSessionActive(session.id) ?? false,
			duration: file?.duration ?? null,
			segmentDurationSeconds,
		});
	}

	private async readBufferAnalysis(
		session: StreamingSession,
		playlistPath: string,
		segmentDurationSeconds: number,
	): Promise<HlsBufferAnalysis> {
		try {
			const result = await playlistFileCache.read(session.id, playlistPath, segmentDurationSeconds, session.generation);

			return result.analysis;
		} catch {
			// No playlist means no progress (the same zeros as analyzing a missing playlist).
			return { complete: false, segments: [], ranges: [], bufferedSeconds: 0, bufferedUntil: 0 };
		}
	}
}

/** Parses ffmpeg's `time=HH:MM:SS.micro` (also bare `MM:SS.micro`) into milliseconds, splitting the stamp once. */
export function parseTimeToMs(time: string): number | null {
	const parts = time.trim().split(":");
	if (parts.length < 2 || parts.length > 3) return null;

	let total = 0;
	for (const partStr of parts) {
		if (!partStr) return null;

		const part = Number.parseFloat(partStr);
		if (Number.isNaN(part)) return null;

		total = total * 60 + part;
	}

	return Math.round(total * 1000);
}

export const transcodeProgressMonitor = new TranscodeProgressMonitor();
