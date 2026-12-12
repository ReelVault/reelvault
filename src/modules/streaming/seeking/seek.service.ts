import type { StreamSeekResponse } from "@reelvault/sdk/common";
import { defaultFindForStreamingDuration, defaultRequireSession } from "@/modules/streaming/contracts.utils";
import { streamingManager as streamingRuntimeService } from "@/modules/streaming/runtime/streaming.manager";
import type { RequireSession } from "@/modules/streaming/streaming.types";
import { clampSeekOffsetToDuration } from "@/modules/streaming/utils/playback-budgets.utils";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { delay } from "@/utils/async/cancellation.utils";
import { assertFound, DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { isFiniteNumber } from "@/utils/types/type.utils";
import { runBeforeSeek } from "./seek.hooks";

interface ServiceDependencies {
	requireSession: RequireSession;
	findForStreamingDuration: (fileId: string) => Promise<{ duration: number | null } | undefined>;
	getSessionDecision: typeof streamingRuntimeService.getSessionDecision;
	seekTo: typeof streamingRuntimeService.seekTo;
}

const defaultDependencies: ServiceDependencies = {
	requireSession: defaultRequireSession,
	findForStreamingDuration: defaultFindForStreamingDuration,
	getSessionDecision: (sessionId) => streamingRuntimeService.getSessionDecision(sessionId),
	seekTo: (sessionId, position, decision) => streamingRuntimeService.seekTo(sessionId, position, decision),
};

const DECISION_WAIT_MS = 2_000;
const DECISION_POLL_MS = 100;

export class SeekService {
	readonly serviceName = "SeekService";
	readonly logger = createLogger("SeekService");

	private readonly dependencies: ServiceDependencies;

	private readonly decisionWaitMs: number;

	constructor(dependencies: ServiceDependencies = defaultDependencies, decisionWaitMs = DECISION_WAIT_MS) {
		this.dependencies = dependencies;
		this.decisionWaitMs = decisionWaitMs;
	}

	async seek(sessionId: string, requestedPosition: number | null | undefined, signal?: AbortSignal): Promise<StreamSeekResponse> {
		const { requireSession, findForStreamingDuration, getSessionDecision, seekTo } = this.dependencies;
		const access = requireSession(sessionId);
		const file = await findForStreamingDuration(access.mediaFileId);
		assertFound(file, "Streaming", access.mediaFileId);

		const duration = file.duration ?? null;
		const requested = isFiniteNumber(requestedPosition) ? requestedPosition : 0;
		const rawPosition = await runBeforeSeek(sessionId, requested, duration);
		// SessionSeeker owns the seek-offset clamp; this only reports the clamped
		// position back to the client (route contract: [0, duration - EOF guard]).
		const position = clampSeekOffsetToDuration(rawPosition, duration);
		// A seek can arrive moments after the session was created, before its playback decision is
		// stored; wait briefly instead of bouncing the client with a retryable error.
		let decision = getSessionDecision(sessionId);
		for (let waited = 0; !decision && waited < this.decisionWaitMs; waited += DECISION_POLL_MS) {
			await delay(DECISION_POLL_MS, signal);
			// A session released while we wait must answer as gone, not as "not ready yet".
			requireSession(sessionId);
			decision = getSessionDecision(sessionId);
		}
		if (!decision)
			throw new DomainError("timeout", "Streaming session is not ready yet. Try again in a moment.", {
				code: "stream.not_ready",
			});

		const { startTime, reusedBuffer } = await seekTo(sessionId, rawPosition, decision);
		pluginEventBus.publish("playback.seeked", { sessionId, position });

		return { position, startTime, reusedBuffer };
	}
}

export const seekService = new SeekService();
