import type { RealtimeEventName, SessionLifecycleState, StreamHeartbeatResponse } from "@reelvault/sdk/common";
import type { PluginEventInput } from "@reelvault/sdk/plugin";
import { realtimeService } from "@/modules/realtime/realtime.service";
import { defaultRequireSession } from "@/modules/streaming/contracts.utils";
import { streamingManager as streamingRuntimeService } from "@/modules/streaming/runtime/streaming.manager";
import type { RequireSession } from "@/modules/streaming/streaming.types";
import { playbackProgressService } from "@/services/playback/playback-progress.service";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { createLogger } from "@/utils/logger.utils";
import { isFiniteNumber, isNullish } from "@/utils/type.utils";

type PauseTransition = "paused" | "resumed";
type TransitionEvent = "playback.paused" | "playback.resumed";

interface HeartbeatProgress {
	position?: number | null;
	audioStreamIndex?: number | null;
	subtitleId?: string | null;
	duration?: number | null;
	isPaused?: boolean | null;
	/** Present when the client or automation marks the transition as non-user-driven. */
	isAutomated?: boolean | null;
}

interface ServiceDependencies {
	requireSession: RequireSession;
	keepAlive: (sessionId: string) => void;
	getSessionState: (sessionId: string) => { state: SessionLifecycleState; generation: number } | undefined;
	updatePlaybackProgress: typeof playbackProgressService.updatePlaybackProgress;
	sendSessionEvent?: (sessionId: string, event: RealtimeEventName, payload: unknown) => void;
	recordPosition?: (sessionId: string, positionSeconds: number | undefined, paused: boolean | null) => PauseTransition | undefined;
	publishTransition?: (event: TransitionEvent, payload: PluginEventInput<"playback.paused">) => void;
}

const defaultDependencies: ServiceDependencies = {
	requireSession: defaultRequireSession,
	keepAlive: (sessionId) => streamingRuntimeService.keepAlive(sessionId),
	getSessionState: (sessionId) => streamingRuntimeService.getSessionState(sessionId),
	updatePlaybackProgress: (fileId, body, profileId, context) =>
		playbackProgressService.updatePlaybackProgress(fileId, body, profileId, context),
	sendSessionEvent: (sessionId, event, payload) => realtimeService.sendToSession(sessionId, event, payload),
	recordPosition: (sessionId, positionSeconds, paused) =>
		streamingRuntimeService.recordHeartbeatPosition(sessionId, positionSeconds, paused),
	publishTransition: (event, payload) => {
		if (event === "playback.paused") pluginEventBus.publish("playback.paused", payload);
		else pluginEventBus.publish("playback.resumed", payload);
	},
};

/** The pause/resume payload is identical for both events; only the event name differs. */
function transitionPayload(input: {
	sessionId: string;
	mediaFileId: string;
	profileId: string;
	userId?: string | undefined;
	position?: number | undefined;
	isAutomated?: boolean | undefined;
}): PluginEventInput<"playback.paused"> {
	const { sessionId, mediaFileId, profileId, userId, position, isAutomated } = input;

	return {
		sessionId,
		mediaFileId,
		profileId,
		...(userId ? { userId } : {}),
		...(isFiniteNumber(position) ? { position } : {}),
		...(isAutomated === undefined ? {} : { isAutomated }),
	};
}

export class HeartbeatService {
	readonly serviceName = "HeartbeatService";
	readonly logger = createLogger("HeartbeatService");

	private readonly dependencies: ServiceDependencies;

	constructor(dependencies: ServiceDependencies = defaultDependencies) {
		this.dependencies = dependencies;
	}

	async execute(sessionId: string, progress?: HeartbeatProgress, userId?: string): Promise<StreamHeartbeatResponse> {
		const { requireSession, keepAlive, getSessionState, sendSessionEvent } = this.dependencies;
		const access = requireSession(sessionId);
		keepAlive(sessionId);

		const transition = this.recordTransition(sessionId, progress);
		const committed = await this.commitProgress(sessionId, access.mediaFileId, access.profileId, progress, userId);
		if (transition && committed) this.emitTransition(sessionId, access, transition, progress, userId);

		const paused = progress?.isPaused ?? null;
		if (sendSessionEvent && (isFiniteNumber(progress?.position) || !isNullish(paused))) {
			sendSessionEvent(sessionId, "playback:session:progress", {
				sessionId,
				position: progress?.position ?? undefined,
				duration: progress?.duration ?? undefined,
				isPaused: progress?.isPaused ?? undefined,
			});
		}

		// Real session state lets the client tell "process finished (healthy)"
		// from "session gone (reconnect)" instead of blindly reconnecting.
		const state = getSessionState(sessionId);

		return {
			status: "ok",
			sessionId,
			timestamp: new Date().toISOString(),
			state: state?.state ?? "active",
			generation: state?.generation ?? 0,
		};
	}

	/** Records the heartbeat's pause state and reports only a real transition to change. */
	private recordTransition(sessionId: string, progress: HeartbeatProgress | undefined): PauseTransition | undefined {
		const { recordPosition } = this.dependencies;
		if (!recordPosition) return undefined;

		const paused = progress?.isPaused ?? null;
		const position = progress?.position;
		if (!isFiniteNumber(position) && isNullish(paused)) return undefined;

		return recordPosition(sessionId, isFiniteNumber(position) ? position : undefined, paused);
	}

	/** A startup heartbeat at 0 must not overwrite the resume point. */
	private async commitProgress(
		sessionId: string,
		mediaFileId: string,
		profileId: string,
		progress: HeartbeatProgress | undefined,
		userId: string | undefined,
	): Promise<boolean> {
		const { updatePlaybackProgress } = this.dependencies;
		if (!isFiniteNumber(progress?.position) || progress.position <= 0) return true;

		try {
			await updatePlaybackProgress(mediaFileId, progress, profileId, {
				sessionId,
				...(userId ? { userId } : {}),
				...(isAutomatedOf(progress) === undefined ? {} : { isAutomated: isAutomatedOf(progress) }),
			});

			return true;
		} catch (error) {
			this.logger.error("Heartbeat progress write failed", error, { sessionId });

			return false;
		}
	}

	private emitTransition(
		sessionId: string,
		access: { mediaFileId: string; profileId: string },
		transition: PauseTransition,
		progress: HeartbeatProgress | undefined,
		userId: string | undefined,
	): void {
		const { publishTransition } = this.dependencies;
		if (!publishTransition) return;

		const isAutomated = isAutomatedOf(progress);
		const event: TransitionEvent = transition === "paused" ? "playback.paused" : "playback.resumed";
		publishTransition(
			event,
			transitionPayload({
				sessionId,
				mediaFileId: access.mediaFileId,
				profileId: access.profileId,
				userId,
				position: isFiniteNumber(progress?.position) ? progress.position : undefined,
				isAutomated,
			}),
		);
	}
}

function isAutomatedOf(progress: HeartbeatProgress | undefined): boolean | undefined {
	return progress?.isAutomated ?? undefined;
}

export const heartbeatService = new HeartbeatService();
