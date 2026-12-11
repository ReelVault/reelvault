import type { PlaybackDecision } from "@reelvault/sdk/common";
import { serverConfig } from "@/config/server/server.config";
import { defaultRequireSession } from "@/modules/streaming/contracts.utils";
import { streamingManager as streamingRuntimeService } from "@/modules/streaming/runtime/streaming.manager";
import type { SeekResult } from "@/modules/streaming/streaming.types";
import { INIT_SEGMENT_FILE_NAME, isSegmentFile } from "@/modules/streaming/utils/segment-name.utils";
import { recoverySegmentTimeoutMs } from "@/modules/streaming/utils/stream-timings.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { implicitSeekCoordinator } from "./implicit-seek.coordinator";
import { SegmentLookup, type SegmentWaitContext } from "./segment.lookup";

function assertSafeSegment(segment: string): void {
	if (!isSegmentFile(segment)) {
		throw new DomainError("validation", "Invalid segment name", { code: "stream.segment_name_invalid" });
	}
}

/** A segment is obsolete when it predates the first one the running process writes. */
function isObsoleteSegment(
	segmentInfo: { startTime: number; index: number },
	sessionStartTime: number | undefined,
	firstSegmentIndex: number | undefined,
): boolean {
	if (firstSegmentIndex !== undefined) return segmentInfo.index < firstSegmentIndex;

	// Before the process attached the start number is unknown: fall back to the
	// segment's nominal start against the session start.
	return sessionStartTime !== undefined && segmentInfo.startTime < sessionStartTime;
}

export interface SegmentServiceRuntime {
	keepAlive(sessionId: string): void;
	beginSegment(sessionId: string): void;
	endSegment(sessionId: string): void;
	getSessionStartTime(sessionId: string): number | undefined;
	getFirstSegmentIndex(sessionId: string): number | undefined;
	getSegmentInfo(segment: string): { startTime: number; index: number } | null;
	getFilePath(sessionId: string, segment: string): string;
	isSessionSeeking(sessionId: string): boolean;
	getSessionDecision(sessionId: string): PlaybackDecision | undefined;
	seekTo(sessionId: string, position: number, decision: PlaybackDecision): Promise<SeekResult> | SeekResult;
}

export interface SegmentServiceLookup {
	find(context: SegmentWaitContext): Promise<Blob | undefined> | Blob | undefined;
	readAfterSeek(context: SegmentWaitContext, timeoutMs: number): Promise<Blob>;
}

export interface SegmentServiceImplicitSeek {
	tryBegin(sessionId: string): boolean;
	announceSeeked(params: { sessionId: string; startTime: number; position: number }): void;
}

export interface ServiceDependencies {
	requireSession: (sessionId: string, label?: string) => unknown;
	runtime: SegmentServiceRuntime;
	lookup: SegmentServiceLookup;
	implicitSeek: SegmentServiceImplicitSeek;
	recoveryTimeoutMs?: number;
}

const defaultDependencies: ServiceDependencies = {
	requireSession: defaultRequireSession,
	runtime: streamingRuntimeService,
	lookup: new SegmentLookup(),
	implicitSeek: implicitSeekCoordinator,
};

export class SegmentService {
	readonly serviceName = "SegmentService";
	readonly logger = createLogger("SegmentService");

	private readonly dependencies: ServiceDependencies;

	constructor(dependencies: ServiceDependencies = defaultDependencies) {
		this.dependencies = dependencies;
	}

	async get(sessionId: string, segment: string, signal?: AbortSignal): Promise<Blob> {
		assertSafeSegment(segment);
		this.dependencies.requireSession(sessionId);
		const runtime = this.dependencies.runtime;
		runtime.keepAlive(sessionId);
		// A long segment wait must not let the inactivity reaper expire the session.
		runtime.beginSegment(sessionId);

		try {
			const segmentDuration = serverConfig.stream.hlsSegmentDurationSeconds;
			const sessionStartTime = runtime.getSessionStartTime(sessionId);
			const segmentInfo = segment === INIT_SEGMENT_FILE_NAME ? null : runtime.getSegmentInfo(segment);

			if (segmentInfo && isObsoleteSegment(segmentInfo, sessionStartTime, runtime.getFirstSegmentIndex(sessionId))) {
				throw new DomainError("not_found", `Obsolete segment requested: ${segment}`, { code: "stream.segment_obsolete" });
			}

			const context: SegmentWaitContext = {
				segment,
				filePath: runtime.getFilePath(sessionId, segment),
				signal,
				isSeeking: () => runtime.isSessionSeeking(sessionId),
				isNearActiveWindow:
					segmentInfo !== null && sessionStartTime !== undefined && segmentInfo.startTime <= sessionStartTime + segmentDuration * 2,
			};

			const existing = await this.dependencies.lookup.find(context);
			if (existing) return existing;

			this.logger.warn(`Segment missing ahead, triggering fast seek: ${segment}`, { sessionId });

			const decision = runtime.getSessionDecision(sessionId);
			if (!decision)
				throw new DomainError("timeout", "Streaming session is not ready yet. Try again in a moment.", { code: "stream.not_ready" });

			// Consume the cooldown only when a seek actually starts: a not-ready
			// session must not burn the token for the next request.
			if (!this.dependencies.implicitSeek.tryBegin(sessionId)) {
				throw new DomainError("not_found", `Segment not found (implicit seek cooldown): ${segment}`, { code: "stream.segment_not_found" });
			}

			const seekResult = await runtime.seekTo(sessionId, segmentInfo?.startTime ?? 0, decision);
			this.dependencies.implicitSeek.announceSeeked({
				sessionId,
				startTime: seekResult.startTime,
				position: segmentInfo?.startTime ?? 0,
			});

			const recoveryTimeoutMs = this.dependencies.recoveryTimeoutMs ?? recoverySegmentTimeoutMs();

			return await this.dependencies.lookup.readAfterSeek(context, recoveryTimeoutMs);
		} finally {
			runtime.endSegment(sessionId);
		}
	}
}

export const segmentService = new SegmentService();
