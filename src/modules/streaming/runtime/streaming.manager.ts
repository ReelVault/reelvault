import { join } from "node:path";

import type { PlaybackDecision, SessionLifecycleState, TranscodeConfig } from "@reelvault/sdk/common";

import { bootConfig } from "@/config/server/boot.config";
import { serverConfig } from "@/config/server/server.config";
import { getEffectiveHwaccel, getToneMappingMethod } from "@/integrations/ffmpeg/capabilities/ffmpeg.capabilities";
import type { ProbeBudget } from "@/integrations/ffprobe/ffprobe.types";
import { getBufferedSeekStart } from "@/modules/streaming/buffer/hls-buffer.utils";
import { PlaylistWaiter } from "@/modules/streaming/buffer/playlist.waiter";
import { ProcessManager } from "@/modules/streaming/ffmpeg/process.manager";
import { resolveSoftwareTranscodeLimit, usesSoftwareVideoEncode } from "@/modules/streaming/ffmpeg/software-fallback.policy";
import { playlistFileCache } from "@/modules/streaming/playlist/playlist.cache";
import { SessionSeeker } from "@/modules/streaming/seeking/session.seeker";
import { implicitSeekCoordinator } from "@/modules/streaming/segments/implicit-seek.coordinator";
import type {
	HlsBufferAnalysis,
	SessionReleaseOutcome,
	StreamingLifecycleCallbacks,
	StreamingSession,
	TerminatedSessionEntry,
} from "@/modules/streaming/streaming.types";
import { resolveSeekTimelineStart } from "@/modules/streaming/utils/seek-timeline.utils";
import { parseSegmentName, PLAYLIST_FILE_NAME } from "@/modules/streaming/utils/segment-name.utils";
import { cleanupIntervalMs, playlistTimeoutMs } from "@/modules/streaming/utils/stream-timings.utils";
import { findAuthSessionValidity } from "@/services/auth/sessions/session-validity.service";
import { detachCatching } from "@/utils/async/promise.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { isFiniteNumber } from "@/utils/types/type.utils";

import { SessionReservationTracker } from "./session-state/session-reservation.tracker";
import { type AuthSessionSweepResult, SessionReaper } from "./session-state/session.reaper";
import { type SessionContext, SessionStore } from "./session-state/session.store";
import { buildSessionDiagnostics, type StreamEnvironment, toProfileSessionView } from "./session-views.mapper";
import { transcodeProgressMonitor } from "./transcode-progress.monitor";

const noOpLifecycleCallbacks: StreamingLifecycleCallbacks = {
	cancelOperation: async () => {
		// intentionally empty
	},
	onSessionStarted: () => {
		// intentionally empty
	},
	onSessionEnded: () => {
		// intentionally empty
	},
};

interface ManagerStartInput {
	sessionId: string;
	inputPath: string;
	decision: PlaybackDecision;
	startTime?: number | undefined;
	operationId?: string | undefined;
	timelineStart?: number | undefined;
	/** The session this start replaces; its slot does not count against the server cap. */
	excludeSessionId?: string | undefined;
	/** FULL-budget override for the one-shot probe retry; absent on the normal path. */
	probeBudget?: ProbeBudget | undefined;
	signal?: AbortSignal | undefined;
}

/**
 * Runtime facade over the streaming sub-services. Owns no playback state
 * itself — `SessionStore` is the single source of truth. A session is one
 * entity for the whole viewing: seek/quality changes restart the FFmpeg
 * process inside it (`generation` bumps) and never recreate the session.
 */
class StreamingManager {
	readonly logger = createLogger(this.constructor.name);
	private readonly store = new SessionStore();
	private readonly reservations: SessionReservationTracker;
	private readonly processManager: ProcessManager;
	private readonly seeker: SessionSeeker;
	private readonly playlistWaiter: PlaylistWaiter;
	private readonly reaper: SessionReaper;
	private readonly softwareFallbackSessions = new Set<string>();
	private readonly fullProbeRetrySessions = new Set<string>();
	/** In-flight segment requests per session — a long wait counts as activity. */
	private readonly inflightSegments = new Map<string, number>();
	/** Grace timers for sessions replaced by a switch, keyed by the replaced session. */
	private readonly graceReleases = new Map<string, ReturnType<typeof setTimeout>>();
	/** Encoder environment captured at registration; WeakMap so released sessions are collected. */
	private readonly streamEnvironments = new WeakMap<StreamingSession, StreamEnvironment>();

	private readonly config: TranscodeConfig;
	private lifecycleCallbacks = noOpLifecycleCallbacks;

	constructor(config: TranscodeConfig) {
		this.config = config;
		transcodeProgressMonitor.attachStore(this.store);
		this.reservations = new SessionReservationTracker(
			this.store,
			() => this.config.maxSessions,
			() => serverConfig.stream.maxSessionsPerUser,
		);
		this.processManager = new ProcessManager(config, this.store, this.reservations);
		this.seeker = new SessionSeeker(this.store, serverConfig.stream.seekDebounceMs, (sessionId, offset, decision) =>
			this.doSeek(sessionId, offset, decision),
		);
		this.playlistWaiter = new PlaylistWaiter(
			this.store,
			this.reservations,
			(id, file) => this.getFilePath(id, file),
			config.hlsSegmentDuration,
		);
		this.reaper = new SessionReaper({
			store: this.store,
			reservations: this.reservations,
			processManager: this.processManager,
			playlistFiles: playlistFileCache,
			seeker: this.seeker,
			playlistWaiter: this.playlistWaiter,
			softwareFallbackSessions: this.softwareFallbackSessions,
			fullProbeRetrySessions: this.fullProbeRetrySessions,
			implicitSeek: implicitSeekCoordinator,
			releaseExpiredAuthSessions: async (now) => await this.releaseExpiredAuthSessions(now),
		});

		this.reaper.startInactivityTimer(
			{
				inactivityTimeout: () => serverConfig.stream.inactivityTimeoutMs,
				cleanupInterval: cleanupIntervalMs,
				isBusy: (id) => this.hasInflightSegment(id),
			},
			(id, reason, shouldRelease) => this.releaseSession(id, reason, shouldRelease),
		);
	}

	configureLifecycleCallbacks(callbacks: StreamingLifecycleCallbacks): void {
		this.lifecycleCallbacks = callbacks;
	}

	async startSession({
		sessionId,
		inputPath,
		decision,
		startTime = 0,
		operationId,
		timelineStart = startTime,
		excludeSessionId,
		probeBudget,
		signal,
	}: ManagerStartInput): Promise<void> {
		const session = this.store.get(sessionId);
		if (!session)
			throw new DomainError("not_found", `Session access was not registered: ${sessionId}`, { code: "stream.session_not_found" });

		signal?.throwIfAborted();
		const generationBefore = session.generation;

		try {
			// awaits: sequential — the progress monitor attaches to the process after it starts
			await this.processManager.startSession({
				sessionId,
				session,
				inputPath,
				decision,
				startTime,
				timelineStart,
				excludeSessionId,
				operationId,
				probeBudget,
				signal,
			});
			// The process is alive: keep the streaming-session operation open with a
			// live encode percent instead of letting it complete with stream-init.
			await transcodeProgressMonitor.onProcessAttached(sessionId);
			if (generationBefore === 0 && session.generation === 1) {
				this.lifecycleCallbacks.onSessionStarted({ sessionId, mediaFileId: session.mediaFileId, profileId: session.profileId });
			}
		} catch (error) {
			this.reservations.release(sessionId);
			this.logger.error("Failed to start streaming session", error, { sessionId, mode: decision.mode, startTime });
			// A post-attach callback may have failed while ffmpeg is already writing
			// into this directory. Kill the process first; deleting the dir under a
			// live encoder leaves it burning CPU on a path that no longer exists.
			// awaits: sequential — the process must stop before its output directory is deleted
			await this.processManager.stopRunningProcess(sessionId, session);
			// Remove the (re)created temp dir on any start failure — an empty dir left
			// behind would linger until the session is released.
			await this.processManager.removeTempDirectory(session.tempDir);
			throw error;
		}
	}

	seekTo(sessionId: string, offset: number, decision: PlaybackDecision): Promise<{ startTime: number; reusedBuffer: boolean }> {
		return this.seeker.seekTo(sessionId, offset, decision, this.config.hlsSegmentDuration, {
			getBufferedSeekStart: (id, pos) => this.bufferedSeekStart(id, pos),
			keepAlive: (id) => this.keepAlive(id),
		});
	}

	isSessionSeeking(sessionId: string): boolean {
		return this.seeker.isSessionSeeking(sessionId);
	}

	getSegmentInfo(segmentName: string): { startTime: number; index: number } {
		return parseSegmentName(segmentName, this.config.hlsSegmentDuration);
	}

	/** Client contact — refreshes liveness regardless of the process state (a finished encode is healthy). */
	keepAlive(sessionId: string): void {
		this.store.touch(sessionId);
	}

	/** Marks a segment request as in-flight so the reaper does not expire it mid-wait. */
	beginSegment(sessionId: string): void {
		const prev = this.inflightSegments.get(sessionId) ?? 0;
		this.inflightSegments.set(sessionId, prev + 1);
	}

	endSegment(sessionId: string): void {
		const count = (this.inflightSegments.get(sessionId) ?? 0) - 1;
		if (count <= 0) this.inflightSegments.delete(sessionId);
		else this.inflightSegments.set(sessionId, count);
	}

	hasInflightSegment(sessionId: string): boolean {
		return (this.inflightSegments.get(sessionId) ?? 0) > 0;
	}

	/**
	 * Keeps the position and pause state a heartbeat reported. Returns only a
	 * real pause/resume transition, so the caller can emit the lifecycle event
	 * after its progress write has committed.
	 */
	recordHeartbeatPosition(
		sessionId: string,
		positionSeconds: number | undefined,
		paused: boolean | null,
	): "paused" | "resumed" | undefined {
		const session = this.store.get(sessionId);
		if (!session) return undefined;

		const previous = session.lastPaused;
		if (paused !== null) session.lastPaused = paused;
		if (isFiniteNumber(positionSeconds)) {
			session.lastPositionSeconds = positionSeconds;
			this.store.recordPlayedPosition(sessionId, positionSeconds, paused);
		}

		if (paused === true && previous !== true) return "paused";
		if (paused === false && previous === true) return "resumed";

		return undefined;
	}

	getSessionState(sessionId: string): { state: SessionLifecycleState; generation: number } | undefined {
		const session = this.store.get(sessionId);
		if (!session) return undefined;

		return { state: session.state, generation: session.generation };
	}

	getFilePath(sessionId: string, fileName: string): string {
		return join(this.config.tempRootDir, sessionId, fileName);
	}

	waitForPlaylist(sessionId: string, timeoutMs = playlistTimeoutMs(), signal?: AbortSignal): Promise<void> {
		return this.playlistWaiter.waitForPlaylist(
			sessionId,
			timeoutMs,
			(sid, session) =>
				// Share the seek mutex: a fallback restart and a seek must not both
				// stop + restart the same session concurrently.
				this.seeker.runExclusive(sid, async () => {
					// The FULL-probe retry runs first; only when it did not restart the
					// session does the software fallback apply.
					const restartedWithFullProbe = await this.processManager.retryWithFullProbeBudget({
						sessionId: sid,
						session,
						fullProbeRetrySessions: this.fullProbeRetrySessions,
						prepareSession: (id) => this.prepareSession(id),
						startSession: (id, target, probeBudget) =>
							this.startSession({
								sessionId: id,
								inputPath: target.inputPath,
								decision: target.decision,
								startTime: target.startTime,
								operationId: target.operationId,
								probeBudget,
							}),
					});
					if (restartedWithFullProbe) return true;

					return this.processManager.retryWithSoftwareEncoder({
						sessionId: sid,
						session,
						softwareFallbackSessions: this.softwareFallbackSessions,
						softwareTranscodeLimit: resolveSoftwareTranscodeLimit(),
						prepareSession: (id) => this.prepareSession(id),
						startSession: (id, target) =>
							this.startSession({
								sessionId: id,
								inputPath: target.inputPath,
								decision: target.decision,
								startTime: target.startTime,
								operationId: target.operationId,
							}),
					});
				}),
			signal,
		);
	}

	/** Stops the running process and clears its output — the session entity itself survives restarts. */
	async prepareSession(sessionId: string): Promise<void> {
		const session = this.store.get(sessionId);
		if (session) {
			await this.processManager.stopRunningProcess(sessionId, session, 300);
			// The release path is not serialized by the seeker lock: if it completed
			// during the await, re-reserving would leak a reservation nothing releases.
			if (this.store.get(sessionId)) this.reservations.forceReserve(sessionId);
			// The temp dir is wiped+recreated by ProcessManager.startSession.
		}

		playlistFileCache.invalidate(sessionId);
		this.playlistWaiter.invalidate(sessionId);
	}

	/** Decision is exposed once the session reached `active` — mirrors "process is up" for clients. */
	getSessionDecision(sessionId: string): PlaybackDecision | undefined {
		const session = this.store.get(sessionId);

		return session?.state === "active" ? session.decision : undefined;
	}

	getSessionStartTime(sessionId: string): number | undefined {
		const session = this.store.get(sessionId);

		return session?.state === "active" ? session.startTime : undefined;
	}

	/** First segment number the running process writes; undefined until a process is attached. */
	getFirstSegmentIndex(sessionId: string): number | undefined {
		return this.store.getFirstSegmentIndex(sessionId);
	}

	/** Position a quality/track switch must resume from (heartbeat or stream start). */
	getSessionPosition(sessionId: string): number {
		return this.store.getPosition(sessionId);
	}

	setSessionContext(sessionId: string, context: SessionContext): void {
		this.store.setContext(sessionId, context);
	}

	getSessionContext(sessionId: string): SessionContext | undefined {
		return this.store.getContext(sessionId);
	}

	getSession(sessionId: string): StreamingSession | undefined {
		return this.store.get(sessionId);
	}

	registerSession(
		sessionId: string,
		access: { mediaFileId: string; profileId: string; decision: PlaybackDecision; inputPath: string; durationMs?: number | null },
	): void {
		const hwaccel = getEffectiveHwaccel();
		const session = this.store.register({
			id: sessionId,
			mediaFileId: access.mediaFileId,
			profileId: access.profileId,
			decision: access.decision,
			inputPath: access.inputPath,
			tempDir: join(this.config.tempRootDir, sessionId),
			softwareVideoTranscode: usesSoftwareVideoEncode(access.decision, hwaccel.type),
			durationMs: access.durationMs ?? null,
		});
		this.streamEnvironments.set(session, { hwaccel, toneMapMethod: getToneMappingMethod() });
	}

	/** Reserve a software-transcode slot before the session exists; false at the capacity cap. */
	tryReserveSoftwareTranscode(sessionId: string, limit: number): boolean {
		return this.store.tryReserveSoftwareTranscode(sessionId, limit);
	}

	/** Software video encodes running (or reserved) for playback sessions right now. */
	countSoftwareVideoTranscodes(): number {
		return this.store.countSoftwareVideoTranscodes();
	}

	releaseSoftwareTranscode(sessionId: string): void {
		this.store.releaseSoftwareTranscode(sessionId);
	}

	getSessionAccess(sessionId: string): { mediaFileId: string; profileId: string } | undefined {
		return this.store.getSessionAccess(sessionId);
	}

	setSessionOperation(sessionId: string, operationId: string): void {
		this.store.setSessionOperation(sessionId, operationId);
	}

	/** Drops a session that never got its first process (failed/aborted stream-init). */
	async discardSession(sessionId: string): Promise<void> {
		const session = this.store.get(sessionId);
		if (session?.state !== "creating" || session.process) return;

		if (this.reservations.isPending(sessionId)) return;

		const tempDir = session.tempDir;
		this.store.delete(sessionId);
		this.reservations.unbindUser(sessionId);
		await this.processManager.removeTempDirectory(tempDir);
	}

	reserveSession(sessionId: string, userId?: string, excludeSessionId?: string): boolean {
		return this.reservations.reserve(sessionId, userId, excludeSessionId);
	}

	explainCapacityLimit(userId?: string): { scope: "user" | "server"; limit: number; active: number } {
		return this.reservations.explainCapacityLimit(userId);
	}

	releaseSessionReservation(sessionId: string): void {
		this.reservations.release(sessionId);
	}

	getActiveSessions(): number {
		return this.store.attachedCount();
	}

	getAllActiveSessions(): StreamingSession[] {
		return this.store.values();
	}

	/**
	 * The media file ids the live sessions play. The delete guards ask this per
	 * file, and copying the whole session list for every one of them turned a
	 * bulk delete into a quadratic scan.
	 */
	getActiveMediaFileIds(): Set<string> {
		return this.store.mediaFileIds();
	}

	/** Active sessions owned by one profile — the remote-control page's list. */
	listSessionsForProfile(profileId: string) {
		return this.store
			.values()
			.filter((session) => session.profileId === profileId)
			.map((session) => toProfileSessionView(session));
	}

	/**
	 * Ends every live session the user started. The reason keeps the `admin` prefix, so the sessions
	 * count as deliberately killed and a client cannot recreate them from a stale link.
	 */
	async releaseSessionsForUser(userId: string, reason: string): Promise<number> {
		return await this.releaseSessionsMatching((sessionId) => this.store.getContext(sessionId)?.userId === userId, reason);
	}

	/**
	 * Ends every live session started under one auth (sign-in) session. Streams
	 * started through an API key carry no auth session id and are not matched.
	 */
	async releaseSessionsForAuthSession(authSessionId: string, reason: string): Promise<number> {
		return await this.releaseSessionsMatching((sessionId) => this.store.getContext(sessionId)?.authSessionId === authSessionId, reason);
	}

	/**
	 * Ends every live session started under one of the user's auth (sign-in)
	 * sessions, sparing the caller's own. Used when all the other sessions were
	 * ended: a session created between reading the ids and ending them is already
	 * gone from the table, so an id list misses it, while the user scope does not.
	 * Streams started through an API key carry no auth session id and are not matched.
	 */
	async releaseAuthSessionsForUserExcept(userId: string, exceptAuthSessionId: string, reason: string): Promise<number> {
		return await this.releaseSessionsMatching((sessionId) => {
			const context = this.store.getContext(sessionId);

			return context?.userId === userId && context.authSessionId !== undefined && context.authSessionId !== exceptAuthSessionId;
		}, reason);
	}

	/**
	 * Ends every live playback session whose sign-in auth session has naturally
	 * expired or disappeared, so a cast receiver does not outlive its sign-in
	 * until the cast link expires. API-key streams carry no auth session id and
	 * are not matched. Reports the earliest moment a remaining live auth session
	 * can become unusable so the reaper paces its next sweep without ever
	 * sweeping later than an expiry.
	 */
	async releaseExpiredAuthSessions(now: number = Date.now()): Promise<AuthSessionSweepResult> {
		const authSessionIds = new Set<string>();
		for (const session of this.store.values()) {
			if (session.state === "ending") continue;
			const authSessionId = this.store.getContext(session.id)?.authSessionId;
			if (authSessionId !== undefined) authSessionIds.add(authSessionId);
		}
		if (authSessionIds.size === 0) return { released: 0, nextCheckAt: null };

		const { unusable, nextCheckAt } = await findAuthSessionValidity([...authSessionIds], new Date(now));
		if (unusable.size === 0) return { released: 0, nextCheckAt };

		const released = await this.releaseSessionsMatching((sessionId) => {
			const context = this.store.getContext(sessionId);

			return context?.authSessionId !== undefined && unusable.has(context.authSessionId);
		}, "auth-session-expired");

		return { released, nextCheckAt };
	}

	/**
	 * Ends every live session started under one API key. Cookie streams carry
	 * no key id and are not matched.
	 */
	async releaseSessionsForApiKey(apiKeyId: string, reason: string): Promise<number> {
		return await this.releaseSessionsMatching((sessionId) => this.store.getContext(sessionId)?.apiKeyId === apiKeyId, reason);
	}

	/** Ends every live session of one profile, whichever credential started it. */
	async releaseSessionsForProfile(profileId: string, reason: string): Promise<number> {
		return await this.releaseSessionsMatching((sessionId) => this.store.get(sessionId)?.profileId === profileId, reason);
	}

	private async releaseSessionsMatching(matches: (sessionId: string) => boolean, reason: string): Promise<number> {
		const sessionIds = this.store
			.values()
			.filter((session) => matches(session.id))
			.map((session) => session.id);
		await Promise.all(sessionIds.map((sessionId) => this.releaseSession(sessionId, reason)));

		return sessionIds.length;
	}

	async getBuffer(sessionId: string): Promise<HlsBufferAnalysis> {
		return await this.readBufferAnalysis(sessionId);
	}

	isSessionActive(sessionId: string): boolean {
		return this.store.isSessionActive(sessionId);
	}

	/** Defers a replaced session's teardown so in-flight segment requests can drain. */
	scheduleGraceRelease(sessionId: string, delayMs: number, release: () => Promise<unknown>): void {
		this.cancelGraceRelease(sessionId);
		const timer = setTimeout(() => {
			this.graceReleases.delete(sessionId);
			detachCatching(release(), (error) => this.logger.error("Failed to release replaced playback session", error, { sessionId }));
		}, delayMs);
		timer.unref();
		this.graceReleases.set(sessionId, timer);
	}

	private cancelGraceRelease(sessionId: string): void {
		const timer = this.graceReleases.get(sessionId);
		if (!timer) return;

		clearTimeout(timer);
		this.graceReleases.delete(sessionId);
	}

	async releaseSession(
		sessionId: string,
		reason: string,
		shouldRelease?: (session: StreamingSession) => boolean,
	): Promise<SessionReleaseOutcome> {
		this.cancelGraceRelease(sessionId);
		if (!this.store.claimRelease(sessionId, shouldRelease)) {
			// Either a teardown is in flight (`ending`) or the session already finished
			// (terminated history) — both mean "already ended", never a resurrection.
			const inFlightOrTerminated = this.store.has(sessionId) || this.store.getTerminatedSession(sessionId);

			return inFlightOrTerminated ? "already-ended" : "unknown";
		}

		await this.reaper.finalizeRelease(sessionId, reason, { tempRootDir: this.config.tempRootDir }, this.lifecycleCallbacks);

		return "released";
	}

	getDiagnostics(sessionId: string) {
		const session = this.store.get(sessionId);
		if (!session) return null;

		return buildSessionDiagnostics(session, this.streamEnvironments.get(session));
	}

	getTerminatedSession(sessionId: string): TerminatedSessionEntry | undefined {
		return this.store.getTerminatedSession(sessionId);
	}

	isProfileTerminatedRecently(profileId: string, mediaFileId: string, withinMs = 20_000): { reason: string } | null {
		return this.store.isProfileTerminatedRecently(profileId, mediaFileId, withinMs);
	}

	async shutdown(): Promise<void> {
		for (const timer of this.graceReleases.values()) clearTimeout(timer);
		this.graceReleases.clear();
		await this.reaper.shutdown((id, reason) => this.releaseSession(id, reason));
	}

	/** Parsed buffer analysis for a session — the seek and diagnostics view over the playlist. */
	private async readBufferAnalysis(sessionId: string): Promise<HlsBufferAnalysis> {
		const result = await playlistFileCache.read(
			sessionId,
			this.getFilePath(sessionId, PLAYLIST_FILE_NAME),
			this.config.hlsSegmentDuration,
			this.store.get(sessionId)?.generation,
		);

		return result.analysis;
	}

	/** Buffered start for a seek position, or null when the position is not buffered. */
	private async bufferedSeekStart(sessionId: string, position: number): Promise<number | null> {
		const analysis = await this.readBufferAnalysis(sessionId);

		return getBufferedSeekStart(analysis, position, this.config.hlsSegmentDuration);
	}

	/**
	 * Seek = kill the current process and start a new one at the offset, under
	 * the same session entity. The generation captured at entry is re-checked
	 * after every await: if a release won the race meanwhile, the seek aborts
	 * instead of resurrecting a torn-down session.
	 */
	private async doSeek(sessionId: string, offset: number, decision: PlaybackDecision): Promise<number | undefined> {
		const session = this.store.get(sessionId);
		if (session?.state !== "active")
			throw new DomainError("not_found", `Session not found: ${sessionId}`, { code: "stream.session_not_found" });

		this.logger.debug("Seeking session", { sessionId, offset, mode: decision.mode });
		const generation = session.generation;

		await this.prepareSession(sessionId);
		// Release claimed while the old process was being stopped — do not restart.
		this.assertSeekStillValid(sessionId, generation);

		const timelineStart = await resolveSeekTimelineStart(decision.mode, session.inputPath, offset);
		// Same check after the keyframe probe await — the release can win there too.
		this.assertSeekStillValid(sessionId, generation);

		await this.startSession({
			sessionId,
			inputPath: session.inputPath,
			decision,
			startTime: offset,
			operationId: session.operationId,
			timelineStart,
		});

		return timelineStart;
	}

	/** Throws when the session was released or restarted since `generation` was captured. */
	private assertSeekStillValid(sessionId: string, generation: number): void {
		const current = this.store.get(sessionId);
		if (current?.state !== "active" || current.generation !== generation) {
			throw new DomainError("not_found", `Session released during seek: ${sessionId}`, { code: "stream.session_released" });
		}
	}
}

export const streamingManager = new StreamingManager({
	get maxSessions() {
		return serverConfig.stream.maxSessions;
	},
	get inactivityTimeout() {
		return serverConfig.stream.inactivityTimeoutMs;
	},
	get cleanupInterval() {
		return cleanupIntervalMs();
	},
	get tempRootDir() {
		return serverConfig.paths.transcodes;
	},
	get hlsSegmentDuration() {
		return bootConfig.stream.hlsSegmentDurationSeconds;
	},
});
