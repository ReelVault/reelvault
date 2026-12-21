import type { RealtimeEventName, SessionLifecycleState, StreamHeartbeatResponse } from "@reelvault/sdk/common";
import type { PluginEventInput } from "@reelvault/sdk/plugin";

import { systemSettingsStore } from "@/config/system-settings.store";
import { realtimeService } from "@/modules/realtime/realtime.service";
import { defaultRequireSession } from "@/modules/streaming/contracts.utils";
import { streamingManager as streamingRuntimeService } from "@/modules/streaming/runtime/streaming.manager";
import type { RequireSession } from "@/modules/streaming/streaming.types";
import { isCompleted } from "@/modules/streaming/utils/playback-position.utils";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { detach } from "@/utils/async/promise.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { isFiniteNumber, isNullish } from "@/utils/types/type.utils";

import { type PlaybackCompletionContext, playbackProgressService } from "./playback-progress.service";

/**
 * Resume state is persisted at most once per window per session. The realtime
 * progress frame is still emitted on every heartbeat, so the UI keeps its
 * cadence while the database sees far fewer writes.
 *
 * This is deliberately wall-clock and not scaled by the CPU speed factor: it
 * bounds how much playback a user can lose on a crash, which must not depend
 * on the host. Pruning walks the pending map and the live-session store (a
 * full session scan), so it uses the same window instead of every heartbeat.
 */
function progressPersistWindowMs(): number {
	return systemSettingsStore.get("playback.progressPersistWindowMs");
}

/** A jump this large (or a backwards jump beyond the tolerance) is a seek, not playback. */
function positionDiscontinuitySeconds(): number {
	return systemSettingsStore.get("playback.positionDiscontinuitySeconds");
}

function backwardPositionToleranceSeconds(): number {
	return systemSettingsStore.get("playback.backwardPositionToleranceSeconds");
}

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

/** The latest unpersisted position of one session, with everything needed to write it later. */
interface PendingProgress {
	sessionId: string;
	fileId: string;
	profileId: string;
	body: HeartbeatProgress;
	userId: string | undefined;
	isAutomated: boolean | undefined;
	lastPersistedAtMs: number;
	lastPosition: number;
}

interface CommitProgressInput {
	sessionId: string;
	mediaFileId: string;
	profileId: string;
	progress: HeartbeatProgress | undefined;
	userId: string | undefined;
	transition: PauseTransition | undefined;
}

interface ServiceDependencies {
	requireSession: RequireSession;
	keepAlive: (sessionId: string) => void;
	getSessionState: (sessionId: string) => { state: SessionLifecycleState; generation: number } | undefined;
	updatePlaybackProgress: typeof playbackProgressService.updatePlaybackProgress;
	sendSessionEvent?: (sessionId: string, event: RealtimeEventName, payload: unknown) => void;
	recordPosition?: (sessionId: string, positionSeconds: number | undefined, paused: boolean | null) => PauseTransition | undefined;
	publishTransition?: (event: TransitionEvent, payload: PluginEventInput<"playback.paused">) => void;
	/** Test seam for the wall clock; the production default is `Date.now`. */
	now?: () => number;
	/** Bounds the pending map to the number of live sessions. */
	activeSessionCount?: () => number;
	isSessionActive?: (sessionId: string) => boolean;
	/** Registered on the first pending write, so importing this module adds no bus handler. */
	registerSessionEndFlush?: ((flush: (sessionId: string) => Promise<void>) => () => void) | undefined;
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
	now: () => Date.now(),
	activeSessionCount: () => streamingRuntimeService.getActiveSessions(),
	isSessionActive: (sessionId) => streamingRuntimeService.isSessionActive(sessionId),
	registerSessionEndFlush: (flush) =>
		pluginEventBus.on("heartbeat-progress", "playback.session.ended", ({ sessionId }) => {
			detach(flush(sessionId));
		}),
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
	private readonly pending = new Map<string, PendingProgress>();
	/** Writes already in flight, so shutdown can wait for a session-end flush it did not start. */
	private readonly inFlightFlushes = new Set<Promise<void>>();
	private lastPrunedAtMs = Number.NEGATIVE_INFINITY;
	private sessionEndUnsubscribe: (() => void) | undefined;
	/** The most recent flush failure, kept as the `cause` when a shutdown flush gives up. */
	private lastFlushError: unknown = undefined;

	constructor(dependencies: ServiceDependencies = defaultDependencies) {
		this.dependencies = dependencies;
	}

	async execute(sessionId: string, progress?: HeartbeatProgress, userId?: string): Promise<StreamHeartbeatResponse> {
		const { requireSession, keepAlive, getSessionState, sendSessionEvent } = this.dependencies;
		const access = requireSession(sessionId);
		keepAlive(sessionId);

		const transition = this.recordTransition(sessionId, progress);
		const committed = await this.commitProgress({
			sessionId,
			mediaFileId: access.mediaFileId,
			profileId: access.profileId,
			progress,
			userId,
			transition,
		});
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

	/**
	 * A startup heartbeat at 0 must not overwrite the resume point. Ordinary
	 * heartbeats coalesce into one write per window; pause, seek, completion and
	 * a failed session lookup write immediately so the resume point stays fresh.
	 */
	private async commitProgress(input: CommitProgressInput): Promise<boolean> {
		const { sessionId, mediaFileId, profileId, progress, userId, transition } = input;
		const { updatePlaybackProgress, now } = this.dependencies;
		const position = progress?.position;
		if (!isFiniteNumber(position) || position <= 0) {
			// A pause heartbeat with no position still flushes the last known one.
			if (transition === "paused") await this.flushSession(sessionId);

			return true;
		}

		const at = now?.() ?? Date.now();
		await this.prunePending(at, sessionId);

		const pending = this.pending.get(sessionId);
		const discontinuous = pending ? isPositionDiscontinuity(pending.lastPosition, position) : false;
		const completed = isFiniteNumber(progress?.duration) && isCompleted(position, progress.duration);
		const mustWrite =
			transition === "paused" || discontinuous || completed || !pending || at - pending.lastPersistedAtMs >= progressPersistWindowMs();

		const entry: PendingProgress = {
			sessionId,
			fileId: mediaFileId,
			profileId,
			body: progress ?? {},
			userId,
			isAutomated: isAutomatedOf(progress),
			lastPersistedAtMs: pending?.lastPersistedAtMs ?? at,
			lastPosition: position,
		};
		this.pending.set(sessionId, entry);
		this.ensureSessionEndFlush();

		if (!mustWrite) return true;

		try {
			await updatePlaybackProgress(mediaFileId, progress ?? {}, profileId, progressContext(entry));
			// Only a committed write moves the window forward. A failed one is
			// retried by the next heartbeat with the newer position.
			entry.lastPersistedAtMs = at;
			if (completed) this.pending.delete(sessionId);

			return true;
		} catch (error) {
			// Retry on the next heartbeat, not after another full window.
			const retry = this.pending.get(sessionId);
			if (retry) retry.lastPersistedAtMs = at - progressPersistWindowMs();
			this.logger.error("Heartbeat progress write failed", error, { sessionId });

			return false;
		}
	}

	/** Flushes one session's latest position; called on pause, session end and shutdown. */
	async flushSession(sessionId: string): Promise<void> {
		const pending = this.pending.get(sessionId);
		if (!pending) return;

		this.pending.delete(sessionId);
		const write = this.persistPending(pending);
		this.inFlightFlushes.add(write);
		try {
			await write;
		} finally {
			this.inFlightFlushes.delete(write);
		}
	}

	private async persistPending(pending: PendingProgress): Promise<void> {
		try {
			await this.dependencies.updatePlaybackProgress(pending.fileId, pending.body, pending.profileId, progressContext(pending));
		} catch (error) {
			// Keep the value so a later heartbeat or shutdown can retry the flush. A heartbeat that
			// arrived while this write was in flight holds a newer position, which must win.
			if (!this.pending.has(pending.sessionId)) this.pending.set(pending.sessionId, pending);
			this.lastFlushError = error;
			this.logger.error("Flushing pending heartbeat progress failed", error, { sessionId: pending.sessionId });
		}
	}

	/**
	 * Flushes every pending position before the database closes. Positions that
	 * still cannot be written after both passes are reported by throwing (with
	 * the last write failure as `cause`) instead of silently losing the resume
	 * point: at shutdown this flush is the last chance to persist them.
	 */
	async flushAll(): Promise<void> {
		for (const sessionId of new Set(this.pending.keys())) await this.flushSession(sessionId);
		// A session-end handler may have removed its entry and started a write just
		// before this snapshot; wait for it, then retry anything it put back.
		await Promise.allSettled(this.inFlightFlushes);
		for (const sessionId of new Set(this.pending.keys())) await this.flushSession(sessionId);

		if (this.pending.size > 0) {
			throw new DomainError("internal", "Pending playback progress could not be flushed before shutdown", {
				cause: this.lastFlushError,
				code: "playback.progress_flush_failed",
				params: { pendingSessions: this.pending.size },
			});
		}
	}

	/** Unsubscribes the session-end flush only after every pending position is persisted. */
	async shutdown(): Promise<void> {
		await this.flushAll();
		this.sessionEndUnsubscribe?.();
		this.sessionEndUnsubscribe = undefined;
	}

	private ensureSessionEndFlush(): void {
		const { registerSessionEndFlush } = this.dependencies;
		if (!registerSessionEndFlush || this.sessionEndUnsubscribe) return;

		this.sessionEndUnsubscribe = registerSessionEndFlush((sessionId) => this.flushSession(sessionId));
	}

	/** Keeps pending progress bounded by the live session count and flushes sessions that already ended. */
	private async prunePending(at: number, currentSessionId: string): Promise<void> {
		if (this.pending.size === 0 || at - this.lastPrunedAtMs < progressPersistWindowMs()) return;

		// Normal session ends flush through `playback.session.ended`; this scan is the
		// fallback for an abrupt disconnect. It is cheap only once per window.
		this.lastPrunedAtMs = at;
		const { activeSessionCount, isSessionActive } = this.dependencies;
		for (const sessionId of new Set(this.pending.keys())) {
			if (sessionId !== currentSessionId && isSessionActive?.(sessionId) === false) await this.flushSession(sessionId);
		}

		const limit = activeSessionCount?.() ?? this.pending.size;
		while (this.pending.size > limit) {
			let oldest: string | undefined;
			for (const sessionId of this.pending.keys()) {
				if (sessionId !== currentSessionId) {
					oldest = sessionId;
					break;
				}
			}
			if (!oldest) break;
			await this.flushSession(oldest);
			// A failed write put the entry back: retry on a later window instead of
			// spinning on a database that is currently rejecting writes.
			if (this.pending.has(oldest)) break;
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

function isPositionDiscontinuity(previous: number, next: number): boolean {
	return next < previous - backwardPositionToleranceSeconds() || next > previous + positionDiscontinuitySeconds();
}

function progressContext(pending: PendingProgress): PlaybackCompletionContext {
	return {
		sessionId: pending.sessionId,
		...(pending.userId ? { userId: pending.userId } : {}),
		...(pending.isAutomated === undefined ? {} : { isAutomated: pending.isAutomated }),
	};
}

export const heartbeatService = new HeartbeatService();
