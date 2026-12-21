import { join } from "node:path";

import { MINUTE } from "@/config/server/server.constants";
import { systemResourcesService } from "@/config/system-resources.service";
import { killFfmpegProcessGracefully } from "@/integrations/ffmpeg/process/ffmpeg.process";
import { ffmpegProcessTracker } from "@/integrations/ffmpeg/process/ffmpeg.process-tracker";
import type { ProcessManager } from "@/modules/streaming/ffmpeg/process.manager";
import type { PlaylistFileCache } from "@/modules/streaming/playlist/playlist.cache";
import { transcodeProgressMonitor } from "@/modules/streaming/runtime/transcode-progress.monitor";
import type { SessionSeeker } from "@/modules/streaming/seeking/session.seeker";
import type { StreamingLifecycleCallbacks, StreamingSession } from "@/modules/streaming/streaming.types";
import { workerJobRepository } from "@/repositories/workers/worker-jobs/worker-jobs.repository";
import { detach, mapConcurrent } from "@/utils/async/promise.utils";
import { RecurringTimer } from "@/utils/async/recurring-timer.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { isNullish } from "@/utils/types/type.utils";

import type { SessionReservationTracker } from "./session-reservation.tracker";
import { RESERVATION_DEADLINE_MS, type SessionStore } from "./session.store";

/** What one auth-session expiry sweep reported back for pacing the next one. */
export interface AuthSessionSweepResult {
	/** Playback sessions the sweep ended. */
	released: number;
	/** Earliest moment a remaining live auth session can become unusable; null when none is tracked (re-check next tick). */
	nextCheckAt: number | null;
}

interface SessionReaperDeps {
	store: SessionStore;
	reservations: SessionReservationTracker;
	processManager: Pick<ProcessManager, "removeTempDirectory">;
	playlistFiles: Pick<PlaylistFileCache, "invalidate" | "clear">;
	seeker: SessionSeeker;
	playlistWaiter: { invalidate(id: string): void; clear(): void };
	softwareFallbackSessions: Set<string>;
	fullProbeRetrySessions?: Set<string> | undefined;
	implicitSeek: { invalidate(id: string): void };
	/** Sweeps streams whose sign-in auth session expired; absent in unit tests without a session store. */
	releaseExpiredAuthSessions?: ((now: number) => Promise<AuthSessionSweepResult>) | undefined;
}

/** Best-effort cleanup step: a failure here must not stop the other cleanup steps. */
async function ignoreFailure(work: Promise<unknown>): Promise<void> {
	try {
		await work;
	} catch {
		/* intentionally empty */
	}
}

export class SessionReaper {
	readonly logger = createLogger(this.constructor.name);
	private cleanupTimer: RecurringTimer | null = null;
	private readonly store: SessionStore;
	private readonly reservations: SessionReservationTracker;
	private readonly processManager: Pick<ProcessManager, "removeTempDirectory">;
	private readonly playlistFiles: Pick<PlaylistFileCache, "invalidate" | "clear">;
	private readonly seeker: SessionSeeker;
	private readonly playlistWaiter: { invalidate(id: string): void; clear(): void };
	private readonly implicitSeek: { invalidate(id: string): void };
	private readonly softwareFallbackSessions: Set<string>;
	private readonly fullProbeRetrySessions: Set<string>;
	private readonly releaseExpiredAuthSessions: (now: number) => Promise<AuthSessionSweepResult>;
	private lastTerminationAt = 0;
	/** When the auth-session sweep last ran (or was dispatched), and when its tracked expiry makes it due again. */
	private lastAuthSweepAt = 0;
	private nextAuthSweepAt = 0;

	constructor(deps: SessionReaperDeps) {
		this.store = deps.store;
		this.reservations = deps.reservations;
		this.processManager = deps.processManager;
		this.playlistFiles = deps.playlistFiles;
		this.seeker = deps.seeker;
		this.playlistWaiter = deps.playlistWaiter;
		this.softwareFallbackSessions = deps.softwareFallbackSessions;
		this.fullProbeRetrySessions = deps.fullProbeRetrySessions ?? new Set<string>();
		this.implicitSeek = deps.implicitSeek;
		this.releaseExpiredAuthSessions = deps.releaseExpiredAuthSessions ?? (() => Promise.resolve({ released: 0, nextCheckAt: null }));
	}

	/**
	 * Reconciliation pass — the only server-side mechanism that releases idle
	 * sessions. A session dies exclusively on client silence (`lastActivity` is
	 * refreshed by every heartbeat/playlist/segment/seek): a finished FFmpeg
	 * process (encode-to-EOF) is a healthy state and must never expire a
	 * session a client is still watching.
	 */
	startInactivityTimer(
		config: { inactivityTimeout: () => number; cleanupInterval: number | (() => number); isBusy?: (sessionId: string) => boolean },
		releaseSession: (sessionId: string, reason: string, shouldRelease?: (session: StreamingSession) => boolean) => Promise<unknown>,
	): void {
		const { cleanupInterval } = config;
		const intervalMs = typeof cleanupInterval === "function" ? cleanupInterval : () => cleanupInterval;
		this.cleanupTimer = new RecurringTimer(
			() => this.runReaperTick(Date.now(), config, releaseSession),
			intervalMs,
			(error) => {
				this.logger.error("Streaming session reaper tick failed", error);
			},
		);
		this.cleanupTimer.start();
	}

	/** Public so tests can drive one reconciliation with a pinned clock instead of waiting on the timer. */
	runReaperTick(
		now: number,
		config: { inactivityTimeout: () => number; isBusy?: (sessionId: string) => boolean },
		releaseSession: (sessionId: string, reason: string, shouldRelease?: (session: StreamingSession) => boolean) => Promise<unknown>,
	): void {
		const sessions = this.store.values();
		// An empty store has neither inactive sessions nor stale reservations;
		// only the terminated-history sweep below still has work to do.
		if (sessions.length > 0) {
			// Read the timeout per tick so a runtime settings change applies without
			// restarting the reaper. The timer period is a function interval too.
			const timeout = config.inactivityTimeout();
			const inactiveIds: string[] = [];
			for (const session of sessions) {
				// `creating` sessions are governed by the reservation deadline below;
				// `ending` sessions already have a release in flight.
				if (session.state !== "active") continue;

				// An in-flight seek/restart owns the session clock — it either
				// completes (refreshing activity) or fails without side effects.
				if (this.seeker.isSessionSeeking(session.id)) continue;

				// A long segment wait (up to ~33 s) counts as activity even though it
				// does not touch the clock while blocked.
				if (config.isBusy?.(session.id)) continue;

				if (now - session.lastActivity > timeout) inactiveIds.push(session.id);
			}

			if (inactiveIds.length > 0) {
				detach(
					(async () => {
						try {
							await mapConcurrent(inactiveIds, systemResourcesService.getHeavySubprocessConcurrency(), (id) =>
								// Re-check freshness atomically at claim time: a heartbeat that arrived
								// after this tick must cancel the release.
								releaseSession(id, "inactivity-timeout", (session) => Date.now() - session.lastActivity > timeout),
							);
						} catch {
							// releaseSession owns its error reporting; reaping must keep running.
						}
					})(),
				);
			}

			this.sweepAuthSessions(now);

			// A `creating` session past the deadline with no process is stuck. Do NOT
			// also require `reservations.isPending(id)`: a start failure releases the
			// reservation while leaving the entity, so the session became invisible
			// to both reaper branches and leaked until process restart.
			const deadlineMs = systemResourcesService.scaledTimeoutMs(RESERVATION_DEADLINE_MS);
			const candidates = this.store.findStaleReservations(now, deadlineMs).filter((id) => !this.store.isAttached(id));
			if (candidates.length > 0) {
				detach(
					(async () => {
						try {
							// A queued stream-init job (heavy-subprocess concurrency is 1-2) can
							// outlive the deadline under load — releasing then makes startSession 404.
							const operationIds = candidates
								.map((id) => this.store.get(id)?.operationId)
								.filter((operationId): operationId is string => operationId !== undefined);
							const activeOperations = await workerJobRepository.findActiveOperations(operationIds);
							const staleIds = candidates.filter((id) => {
								const operationId = this.store.get(id)?.operationId;

								return !(operationId && activeOperations.has(operationId));
							});

							if (staleIds.length === 0) return;

							this.logger.warn("Releasing session reservations stuck without a running process", { sessionIds: staleIds });
							await mapConcurrent(staleIds, systemResourcesService.getHeavySubprocessConcurrency(), (id) =>
								// A process may attach while the worker-operations read is in
								// flight; claimRelease re-checks that the session is still
								// process-less before ending it.
								releaseSession(id, "reservation-deadline", (session) => session.state === "creating" && isNullish(session.process)),
							);
						} catch {
							// releaseSession owns its error reporting; reaping must keep running.
						}
					})(),
				);
			}
		}

		// The terminated map only shrinks: sweep it once a minute at most, not
		// every tick of the inactivity timer.
		if (now - this.lastTerminationAt >= MINUTE) this.store.cleanupTerminatedSessions(5 * MINUTE);
	}

	/**
	 * Paces the auth-session expiry sweep: at most once a minute, plus immediately
	 * on the first tick at/after the earliest expiry the last sweep reported. The
	 * sweep only ends playback of a sign-in that is already unusable (validity is
	 * decided by `isSessionActiveAt`, the same rule the session resolver enforces),
	 * so pacing never extends a sign-in's validity: a tracked expiry is swept on
	 * the same first tick as before, and externally shortened rows wait at most
	 * the fallback minute.
	 */
	private sweepAuthSessions(now: number): void {
		if (now < this.nextAuthSweepAt && now - this.lastAuthSweepAt < MINUTE) return;

		this.lastAuthSweepAt = now;
		detach(
			(async () => {
				try {
					const { nextCheckAt } = await this.releaseExpiredAuthSessions(now);
					// No tracked auth session means a cheap in-memory scan next tick, not a DB read.
					this.nextAuthSweepAt = nextCheckAt ?? 0;
				} catch (error) {
					// An unknown state retries on the next tick instead of waiting out the fallback minute.
					this.nextAuthSweepAt = 0;
					this.logger.error("Auth session expiry sweep failed", error);
				}
			})(),
		);
	}

	async finalizeRelease(
		sessionId: string,
		reason: string,
		config: { tempRootDir: string },
		lifecycleCallbacks: StreamingLifecycleCallbacks,
	): Promise<void> {
		// Release was already claimed (state = `ending`), so no process start can
		// land after this read — the handle below is the last one this session had.
		const session = this.store.get(sessionId);
		const playback = this.store.playbackOf(sessionId);
		const process = session?.process ?? null;
		if (process) ffmpegProcessTracker.markIntentionalKill(sessionId);

		try {
			let cancelOperation: Promise<void> | undefined;
			if (session?.operationId) {
				cancelOperation = ignoreFailure(lifecycleCallbacks.cancelOperation(session.operationId));
			}
			let releaseProgress: Promise<void> | undefined;
			if (session?.operationId) {
				releaseProgress = transcodeProgressMonitor.onSessionReleased(sessionId, session.operationId);
			}
			let killProcess: Promise<void> | undefined;
			if (process) {
				killProcess = ignoreFailure(killFfmpegProcessGracefully(process));
			}

			await Promise.all([cancelOperation, releaseProgress, killProcess]);
			if (process) ffmpegProcessTracker.forgetStderrTail(process);

			await this.processManager.removeTempDirectory(session?.tempDir ?? join(config.tempRootDir, sessionId));
		} catch (error) {
			this.logger.error("Failed to cleanup streaming session", error, { sessionId, reason, mode: session?.mode });
		} finally {
			this.store.delete(sessionId);
			this.softwareFallbackSessions.delete(sessionId);
			this.fullProbeRetrySessions.delete(sessionId);
			this.reservations.release(sessionId);
			this.reservations.unbindUser(sessionId);
			this.playlistFiles.invalidate(sessionId);
			this.seeker.cancelSession(sessionId);
			this.playlistWaiter.invalidate(sessionId);
			this.implicitSeek.invalidate(sessionId);
			if (session) {
				this.store.storeTerminated(sessionId, { mediaFileId: session.mediaFileId, profileId: session.profileId }, reason);
				this.lastTerminationAt = Date.now();
				// Lifecycle "ended" mirrors "started" (first successful process attach).
				if (session.generation > 0) {
					try {
						lifecycleCallbacks.onSessionEnded({
							startedAt: session.createdAt,
							sessionId,
							mediaFileId: session.mediaFileId,
							profileId: session.profileId,
							reason,
							operationId: session.operationId,
							playedSeconds: playback.playedSeconds,
							furthestPositionSeconds: playback.furthestPosition,
							durationSeconds: isNullish(session.durationMs) ? null : Math.round(session.durationMs / 1000),
						});
					} catch (error) {
						this.logger.error("Playback session end callback failed", error, { sessionId });
					}
				}
			}

			this.logger.debug("Session cleaned up", {
				sessionId,
				reason,
				...(session ? { mode: session.mode, durationMs: Date.now() - session.createdAt } : {}),
			});
		}
	}

	async shutdown(releaseSession: (sessionId: string, reason: string) => Promise<unknown>): Promise<void> {
		this.logger.info("Shutting down streaming system...");

		this.cleanupTimer?.stop();
		this.cleanupTimer = null;

		this.seeker.cancelAll("Streaming system is shutting down");

		await mapConcurrent(
			this.store.values().map((session) => session.id),
			systemResourcesService.getHeavySubprocessConcurrency(),
			(sessionId) => releaseSession(sessionId, "shutdown"),
		);
		this.store.clear();
		this.reservations.clear();
		this.playlistFiles.clear();
		this.playlistWaiter.clear();
	}
}
