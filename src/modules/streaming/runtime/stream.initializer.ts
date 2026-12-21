import type { PlaybackDecision } from "@reelvault/sdk/common";

import { resolveSeekTimelineStart } from "@/modules/streaming/utils/seek-timeline.utils";
import { toDomainError } from "@/utils/errors/domain.errors";
import type { ApplicationContext } from "@/utils/safe-execute/task-context.types";

import { streamingManager } from "./streaming.manager";

export interface StreamInitData {
	sessionId: string;
	mediaFileId: string;
	filePath: string;
	decision: PlaybackDecision;
	/** Non-zero only for a replacement session started by an in-session switch. */
	startTime?: number | undefined;
	/** The session this replacement supersedes; its slot does not block the replacement's start. */
	excludeSessionId?: string | undefined;
}

export interface StreamInitResult {
	success: boolean;
	message: string;
}

export interface StreamSessionStartInput {
	sessionId: string;
	filePath: string;
	decision: PlaybackDecision;
	startTime: number;
	/** Where the new playlist's timeline begins — a keyframe for direct-stream resumes. */
	timelineStart: number;
	/** Session this replacement supersedes; its slot is discounted from the server cap. */
	excludeSessionId?: string | undefined;
	operationId?: string | undefined;
	signal?: AbortSignal | undefined;
}

export interface StreamInitializerDependencies {
	startSession(input: StreamSessionStartInput): Promise<void>;
	/** Keyframe alignment for a resumed direct-stream; a full media probe is never involved. */
	resolveTimelineStart(mode: string, inputPath: string, offset: number, signal?: AbortSignal): Promise<number>;
	discardSession(sessionId: string): Promise<void>;
	releaseSessionReservation(sessionId: string): void;
}

const defaultDependencies: StreamInitializerDependencies = {
	startSession: (input) =>
		streamingManager.startSession({
			sessionId: input.sessionId,
			inputPath: input.filePath,
			decision: input.decision,
			startTime: input.startTime,
			timelineStart: input.timelineStart,
			excludeSessionId: input.excludeSessionId,
			operationId: input.operationId,
			signal: input.signal,
		}),
	resolveTimelineStart: (mode, inputPath, offset, signal) => resolveSeekTimelineStart(mode, inputPath, offset, undefined, signal),
	discardSession: (sessionId) => streamingManager.discardSession(sessionId),
	releaseSessionReservation: (sessionId) => streamingManager.releaseSessionReservation(sessionId),
};

export class StreamInitializer {
	private readonly dependencies: StreamInitializerDependencies;

	constructor(dependencies: StreamInitializerDependencies = defaultDependencies) {
		this.dependencies = dependencies;
	}

	async initialize(data: StreamInitData, context: ApplicationContext): Promise<StreamInitResult> {
		try {
			context.signal?.throwIfAborted();
			context.logger?.debug("Starting session", {
				sessionId: data.sessionId,
				mediaFileId: data.mediaFileId,
				mode: data.decision.mode,
			});

			let failure: ReturnType<typeof toDomainError> | undefined;
			try {
				const startTime = data.startTime ?? 0;
				let timelineStart = startTime;
				if (startTime > 0)
					timelineStart = await this.dependencies.resolveTimelineStart(data.decision.mode, data.filePath, startTime, context.signal);
				await this.dependencies.startSession({
					sessionId: data.sessionId,
					filePath: data.filePath,
					decision: data.decision,
					startTime,
					timelineStart,
					excludeSessionId: data.excludeSessionId,
					operationId: context.correlationId,
					signal: context.signal,
				});
				context.signal?.throwIfAborted();
			} catch (error) {
				failure = toDomainError(error, `Stream initialization failed: ${data.sessionId}`, "stream.initialization_failed");
			}

			try {
				this.dependencies.releaseSessionReservation(data.sessionId);
			} catch (releaseError) {
				failure ??= toDomainError(releaseError, `Stream reservation cleanup failed: ${data.sessionId}`, "stream.cleanup_failed");
			}

			// discardSession() no-ops while the reservation is pending — releasing it must run first, or the access entry leaks forever.
			try {
				await this.dependencies.discardSession(data.sessionId);
			} catch (discardError) {
				failure ??= toDomainError(discardError, `Stream cleanup failed: ${data.sessionId}`, "stream.cleanup_failed");
			}

			if (failure) throw failure;

			return { success: true, message: `Session started for ${data.sessionId}` };
		} catch (error) {
			throw toDomainError(error, `Stream initialization failed: ${data.sessionId}`, "stream.initialization_failed");
		}
	}
}

export const streamInitializer = new StreamInitializer();
