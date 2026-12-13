import type { PlaybackDecision, TranscodeConfig } from "@reelvault/sdk/common";
import type { StreamingSession } from "@reelvault/sdk/common/stream-session.types";
import { FS_STAT_TIMEOUT_MS } from "@/config/server/server.constants";
import { systemSettingsStore } from "@/config/system-settings.store";
import { getEffectiveHwaccel } from "@/integrations/ffmpeg/capabilities/ffmpeg.capabilities";
import { segmentStartNumber } from "@/integrations/ffmpeg/output/ffmpeg.hls-muxer";
import { killFfmpegProcessGracefully, waitForExitWithTimeout } from "@/integrations/ffmpeg/process/ffmpeg.process";
import { ffmpegProcessTracker } from "@/integrations/ffmpeg/process/ffmpeg.process-tracker";
import { FULL_PROBE_BUDGET, probeBudgetForFormat } from "@/integrations/ffprobe/ffprobe.probe-budgets";
import type { ProbeBudget } from "@/integrations/ffprobe/ffprobe.types";
import type { SessionStore } from "@/modules/streaming/runtime/session-state/session.store";
import type { SessionReservationTracker } from "@/modules/streaming/runtime/session-state/session-reservation.tracker";
import { withTimeout } from "@/utils/async/promise.utils";
import { DomainError } from "@/utils/errors/domain.errors";
import { createDirectory, deleteTemporaryDirectory, directoryExists } from "@/utils/filesystem/directory.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { isSoftwareFallbackEligible } from "./software-fallback.policy";
import { createStrategyRegistry } from "./strategies/strategy.factory";

interface ProcessStartInput {
	sessionId: string;
	session: StreamingSession;
	inputPath: string;
	decision: PlaybackDecision;
	startTime: number;
	timelineStart: number;
	/** The session this start replaces; its attached slot is discounted from the server cap. */
	excludeSessionId?: string | undefined;
	operationId?: string | undefined;
	/** FULL-budget override for the one-shot probe retry; absent on the normal path. */
	probeBudget?: ProbeBudget | undefined;
	signal?: AbortSignal | undefined;
}

export class ProcessManager {
	readonly logger = createLogger(this.constructor.name);
	private readonly strategies: ReturnType<typeof createStrategyRegistry>;
	private readonly config: TranscodeConfig;
	private readonly store: SessionStore;
	private readonly reservations: SessionReservationTracker;

	constructor(config: TranscodeConfig, store: SessionStore, reservations: SessionReservationTracker) {
		this.config = config;
		this.store = store;
		this.reservations = reservations;
		this.strategies = createStrategyRegistry(config);
	}

	async startSession({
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
	}: ProcessStartInput): Promise<void> {
		signal?.throwIfAborted();

		// Capacity counts sessions that already ran a process; a restart (seek,
		// software fallback) re-enters through here and keeps its reserved slot.
		// A switch replacement discounts the session it supersedes: the old one is
		// still attached until the new playlist is playable.
		const isRestart = session.generation > 0;
		const attachedSessions = this.store.attachedCount(excludeSessionId);
		if (!isRestart && attachedSessions >= this.config.maxSessions) {
			throw new DomainError("conflict", `Concurrent stream limit reached (${this.config.maxSessions})`, {
				code: "stream.limit_reached",
				params: {
					scope: "server",
					limit: this.config.maxSessions,
					active: attachedSessions,
					retryAfterSeconds: systemSettingsStore.get("stream.sessionLimitRetryAfterSeconds"),
				},
			});
		}

		if (session.process) await this.stopRunningProcess(sessionId, session);

		if (operationId) session.operationId = operationId;

		signal?.throwIfAborted();
		if (isRestart) {
			// A seek/restart writes into a directory that already held segments:
			// wipe it so the new playlist cannot serve stale ones.
			await this.ensureTempDirectory(session.tempDir);
		} else {
			// A brand-new session id owns a fresh path; the startup sweep is the
			// backstop for anything left behind by a crashed process.
			await createDirectory(session.tempDir);
		}

		const strategy = this.strategies[decision.mode];
		signal?.throwIfAborted();
		const process = await strategy.startSession({
			sessionId,
			inputPath,
			outputDir: session.tempDir,
			decision,
			startTime,
			operationId: session.operationId,
			probeBudget,
		});
		try {
			// A worker timeout may fire while ffmpeg was spawning; the job is
			// already failed then, so the fresh process must not attach.
			signal?.throwIfAborted();
			// The muxer numbers segments from the requested source offset, not from
			// the timeline start a direct-stream keyframe probe may move back.
			const firstSegmentIndex = segmentStartNumber(startTime, this.config);
			// Atomic: refuses a session whose release was claimed while ffmpeg spawned.
			this.store.attachProcess(sessionId, process, timelineStart, firstSegmentIndex);
		} catch (error) {
			ffmpegProcessTracker.markIntentionalKill(sessionId);

			// awaits: sequential — waits for the exit only after the kill was sent
			await killFfmpegProcessGracefully(process).catch((killError: unknown) => {
				this.logger.warn("Failed to kill orphaned ffmpeg during session start rollback", { sessionId, error: killError });
			});
			await waitForExitWithTimeout(process);

			throw error;
		}

		this.reservations.markStarted(sessionId);

		this.logger.info("Session started", { sessionId, inputPath, mode: decision.mode, startTime, timelineStart, reason: decision.reason });
	}

	async stopRunningProcess(sessionId: string, session: StreamingSession, timeoutMs?: number): Promise<void> {
		const process = session.process;
		if (process) {
			ffmpegProcessTracker.markIntentionalKill(sessionId);
			// awaits: sequential — waits for the exit only after the kill was sent
			await killFfmpegProcessGracefully(process, timeoutMs).catch((killError: unknown) => {
				// A failed kill leaves an orphan ffmpeg consuming CPU and writing into
				// a temp dir that is about to be deleted — must be visible.
				this.logger.warn("Failed to kill ffmpeg process gracefully", { sessionId, error: killError });
			});
			await waitForExitWithTimeout(process);
			ffmpegProcessTracker.forgetStderrTail(process);
			this.store.detachProcess(sessionId, process);
		}
	}

	/**
	 * One-shot retry with FULL probe budgets when the first ffmpeg process died
	 * before producing output: a tiered-down budget can miss streams that hide
	 * late in the file, so ffmpeg exits without an init segment. Returns true
	 * only when a new process was actually started — false (spent, already on
	 * FULL budgets, or the restart failed) lets the caller fall through to the
	 * software-encoder fallback. Unlike that fallback there is no spent-is-true
	 * case: the playlist waiter must be able to try the next fallback.
	 */
	async retryWithFullProbeBudget(options: {
		sessionId: string;
		session: StreamingSession;
		fullProbeRetrySessions: Set<string>;
		prepareSession: (sessionId: string) => Promise<void>;
		startSession: (sessionId: string, session: StreamingSession, probeBudget: ProbeBudget) => Promise<void>;
	}): Promise<boolean> {
		const { sessionId, session, fullProbeRetrySessions, prepareSession, startSession } = options;

		if (fullProbeRetrySessions.has(sessionId)) return false;

		const tier = probeBudgetForFormat(session.decision.formatName);
		if (tier.analyzeduration === FULL_PROBE_BUDGET.analyzeduration && tier.probesize === FULL_PROBE_BUDGET.probesize) return false;

		fullProbeRetrySessions.add(sessionId);
		this.logger.warn("Streaming process died before producing output — retrying once with FULL probe budgets", {
			sessionId,
			mode: session.decision.mode,
			exitCode: session.process?.exitCode,
		});
		try {
			// awaits: sequential — the session is prepared before it starts
			await prepareSession(sessionId);
			await startSession(sessionId, session, FULL_PROBE_BUDGET);

			return true;
		} catch (error) {
			// Clear the one-shot guard so a transient restart failure neither
			// permanently marks the session nor blocks the next fallback.
			fullProbeRetrySessions.delete(sessionId);
			this.logger.error("FULL probe budget retry failed", error, { sessionId });

			return false;
		}
	}

	async retryWithSoftwareEncoder(options: {
		sessionId: string;
		session: StreamingSession;
		softwareFallbackSessions: Set<string>;
		softwareTranscodeLimit: number;
		prepareSession: (sessionId: string) => Promise<void>;
		startSession: (sessionId: string, session: StreamingSession) => Promise<void>;
	}): Promise<boolean> {
		const { sessionId, session, softwareFallbackSessions, softwareTranscodeLimit, prepareSession, startSession } = options;

		if (softwareFallbackSessions.has(sessionId)) return true;

		if (!isSoftwareFallbackEligible(session.decision, getEffectiveHwaccel().type)) return false;

		// A hardware failure must acquire a slot through the same reservation path
		// as a normal software stream. The pending reservation stays as this
		// session's slot until release; without it concurrent failures could all
		// convert to CPU encoding and blow past the cap.
		if (!this.store.tryReserveSoftwareTranscode(sessionId, softwareTranscodeLimit)) {
			this.logger.warn("Software fallback refused at the concurrent software-transcode cap", { sessionId });

			return false;
		}

		softwareFallbackSessions.add(sessionId);
		// Persist the fallback so diagnostics/live-activity report the software
		// decision and a later retry is not considered eligible again.
		this.store.setDecision(sessionId, { ...session.decision, forceSoftware: true });
		this.logger.warn("Hardware encode failed before the first segment — retrying with the software encoder", {
			sessionId,
			exitCode: session.process?.exitCode,
		});
		try {
			// awaits: sequential — the session is prepared before it starts
			await prepareSession(sessionId);
			await startSession(sessionId, session);

			return true;
		} catch (error) {
			// Clear the one-shot guard and the slot so a transient failure neither
			// permanently marks the session nor holds capacity forever.
			softwareFallbackSessions.delete(sessionId);
			this.store.releaseSoftwareTranscode(sessionId);
			this.logger.error("Software encoder fallback failed", error, { sessionId });

			return false;
		}
	}

	async ensureTempDirectory(dirPath: string): Promise<void> {
		// awaits: sequential — the old temp directory is removed before a new one is created
		await this.removeTempDirectory(dirPath);
		await createDirectory(dirPath);
	}

	async removeTempDirectory(dirPath: string): Promise<void> {
		try {
			// A stalled transcodes volume must not hold the session release (and its
			// capacity slot) forever; the startup cleanup sweeps a directory left behind.
			await withTimeout(
				(async () => {
					if (await directoryExists(dirPath)) await deleteTemporaryDirectory(dirPath);
				})(),
				FS_STAT_TIMEOUT_MS * 2,
				`remove temp directory ${dirPath}`,
			);
		} catch (error) {
			this.logger.warn("Could not remove streaming temp directory in time — leaving it for startup cleanup", {
				dirPath,
				error,
			});
		}
	}
}
