import type { PlaybackDecision, PlaybackSession } from "@reelvault/sdk/common";
import { serverConstants } from "@/config/server/server.constants";
import { systemSettingsStore } from "@/config/system-settings.store";
import { getEffectiveHwaccel } from "@/integrations/ffmpeg/ffmpeg.capabilities";
import { assertFFMpegAvailable } from "@/integrations/ffmpeg/ffmpeg.environment";
import type { HdrStatus } from "@/modules/streaming/decisions/playback-decision.resolver";
import type { NetworkQualityProfile } from "@/modules/streaming/decisions/quality-profile.resolver";
import { resolveSegmentModes, type SegmentModes } from "@/modules/streaming/decisions/segment-decision.resolver";
import { type PlaybackSelection, resolveSessionSelection } from "@/modules/streaming/decisions/session-selection.resolver";
import { resolveSoftwareTranscodeLimit, usesSoftwareVideoEncode } from "@/modules/streaming/ffmpeg/software-fallback.policy";
import type { SessionAccessInfo } from "@/modules/streaming/runtime/session-state/session.store";
import type { StreamInitData } from "@/modules/streaming/runtime/stream.initializer";
import { streamingManager as streamingRuntimeService } from "@/modules/streaming/runtime/streaming.manager";
import type {
	CreatePlaybackSessionWithHdr,
	PlaybackSessionInput,
	SessionReleaseOutcome,
	TerminatedSessionEntry,
} from "@/modules/streaming/streaming.types";
import { liveSessionsRepository } from "@/repositories/live-sessions.repository";
import { mediaRepository } from "@/repositories/media-files.repository";
import { profilePreferencesRepository } from "@/repositories/profile-preferences.repository";
import { episodeQueueService, type SessionQueue } from "@/services/playback/episode-queue.service";
import { pluginPlaybackBus } from "@/system/extensions/plugin.playback";
import { assertFound, DomainError } from "@/utils/domain.errors";
import { createLogger } from "@/utils/logger.utils";
import { detachCatching } from "@/utils/promise.utils";
import { runSafely } from "@/utils/safe-execute.utils";
import { isNullish } from "@/utils/type.utils";
import { enqueueStreamInit } from "@/workers/definitions/streaming/stream-initialization.worker";
import { workerService } from "@/workers/worker.service";
import { PlaybackSessionIdempotencyRegistry } from "./playback-session.registry";
import { SessionCreationGuard } from "./session-creation.guard";
import { type PlaybackSessionStartedEvent, publishSessionStarted } from "./session-events.publisher";
import { findSameTitleSession } from "./session-reclaim.resolver";
import { assertSafeId, parseCapabilities, toPlaybackSessionInput } from "./session-request.mapper";
import { isAdminTerminationReason, resolveSessionAccess } from "./stream-access.guard";

type SessionWithSegmentModes = PlaybackSession & { segmentModes: SegmentModes; queue: SessionQueue; hdrStatus: HdrStatus };

export interface SessionLifecycleRuntime {
	isProfileTerminatedRecently(profileId: string, mediaFileId: string, windowMs?: number): { reason: string } | null;
	getActiveSessions(): number;
	getSessionAccess(sessionId: string): SessionAccessInfo | undefined;
	releaseSession(sessionId: string, reason: string): Promise<SessionReleaseOutcome>;
	listSessionsForProfile(profileId: string): Array<{ sessionId: string; mediaFileId: string }>;
	getTerminatedSession(sessionId: string): TerminatedSessionEntry | undefined;
	reserveSession(sessionId: string, userId?: string): boolean;
	tryReserveSoftwareTranscode(sessionId: string, limit: number): boolean;
	releaseSoftwareTranscode(sessionId: string): void;
	explainCapacityLimit(userId?: string): { scope: "user" | "server"; limit: number; active: number };
	registerSession(
		sessionId: string,
		data: { mediaFileId: string; profileId: string; decision: PlaybackDecision; inputPath: string; durationMs?: number | null },
	): void;
	prepareSession(sessionId: string): Promise<void>;
	setSessionOperation(sessionId: string, operationId: string): void;
	releaseSessionReservation(sessionId: string): void;
	discardSession(sessionId: string): Promise<void>;
}

/** The session's boundaries: the stream-init enqueue, the live ffmpeg runtime, the plugin publish and the ffmpeg check. */
export interface ServiceDependencies {
	enqueueStreamInit: (data: StreamInitData, options?: { operationId?: string | undefined }) => Promise<{ operationId?: string | null }>;
	runtime: SessionLifecycleRuntime;
	publisher: (event: PlaybackSessionStartedEvent) => void;
	assertEnvironment: typeof assertFFMpegAvailable;
	authorizePlayback: typeof pluginPlaybackBus.authorize;
}

const defaultDependencies: ServiceDependencies = {
	enqueueStreamInit: (data, options) => enqueueStreamInit(data, options),
	runtime: streamingRuntimeService,
	publisher: publishSessionStarted,
	assertEnvironment: assertFFMpegAvailable,
	authorizePlayback: (context) => pluginPlaybackBus.authorize(context),
};

export class SessionLifecycleService {
	readonly serviceName = "SessionLifecycleService";
	readonly logger = createLogger("SessionLifecycleService");

	private readonly playbackSessionIdempotency = new PlaybackSessionIdempotencyRegistry<SessionWithSegmentModes>();
	private readonly creationGuard = new SessionCreationGuard();
	private readonly dependencies: ServiceDependencies;

	constructor(dependencies: ServiceDependencies = defaultDependencies) {
		this.dependencies = dependencies;
	}

	async createPlaybackSession(
		body: CreatePlaybackSessionWithHdr,
		profileId: string | undefined,
		idempotencyKey: string,
		userId?: string,
		network?: NetworkQualityProfile,
	): Promise<SessionWithSegmentModes> {
		if (!profileId)
			throw new DomainError("unauthorized", "An active profile is required to create a streaming session", {
				code: "auth.profile_required",
			});

		const recentTermination = this.dependencies.runtime.isProfileTerminatedRecently(profileId, body.mediaFileId, 20_000);
		if (recentTermination && isAdminTerminationReason(recentTermination.reason)) {
			throw new DomainError("forbidden", "Playback session was terminated", { code: "stream.session_terminated" });
		}

		return await this.playbackSessionIdempotency.execute(profileId, idempotencyKey, body, async () => {
			this.creationGuard.assertCooldown(profileId);

			return await this.createPlaybackSessionInternal(body.mediaFileId, toPlaybackSessionInput(body, network), profileId, userId);
		});
	}

	getActiveSessions(): number {
		return this.dependencies.runtime.getActiveSessions();
	}

	getSessionAccess(sessionId: string): SessionAccessInfo | undefined {
		assertSafeId(sessionId, "sessionId");

		return this.dependencies.runtime.getSessionAccess(sessionId);
	}

	releasePlaybackSession(sessionId: string): void {
		assertSafeId(sessionId, "sessionId");
		const release = this.dependencies.runtime.releaseSession(sessionId, "client-release");
		detachCatching(release, (error) => this.logger.error("Failed to release playback session", error, { sessionId }));
	}

	getTerminatedSession(sessionId: string): TerminatedSessionEntry | undefined {
		return this.dependencies.runtime.getTerminatedSession(sessionId);
	}

	requireSession(sessionId: string, label = "sessionId"): SessionAccessInfo {
		assertSafeId(sessionId, label);

		return resolveSessionAccess(
			sessionId,
			(id) => this.dependencies.runtime.getSessionAccess(id),
			(id) => this.dependencies.runtime.getTerminatedSession(id),
		);
	}

	/** Reserves the session's slot. At the limit, a same-title session of the profile may give up its slot first. */
	private async reserveSlot(sessionId: string, profileId: string, mediaFileId: string, userId?: string): Promise<void> {
		const { runtime } = this.dependencies;
		if (runtime.reserveSession(sessionId, userId)) return;
		if ((await this.reclaimSameTitleSession(profileId, mediaFileId)) && runtime.reserveSession(sessionId, userId)) return;

		const { scope, limit, active } = runtime.explainCapacityLimit(userId);
		throw new DomainError("too_many_requests", "Concurrent streaming session limit reached. Try again when another stream ends.", {
			code: "stream.limit_reached",
			params: { scope, limit, active, retryAfterSeconds: serverConstants.stream.sessionLimitRetryAfterSeconds },
		});
	}

	/** Ends every session the profile holds, for the close-all action on the remote-control page. Returns how many ended. */
	async releaseAllPlaybackSessions(profileId: string): Promise<number> {
		const { runtime } = this.dependencies;
		const sessions = runtime.listSessionsForProfile(profileId);
		await Promise.all(sessions.map((session) => runtime.releaseSession(session.sessionId, "client-release-all")));

		return sessions.length;
	}

	/**
	 * At the session limit, a profile that starts another version of a title it already streams gives up its older session's
	 * slot instead of being refused by its own session. Returns whether a session was ended.
	 */
	private async reclaimSameTitleSession(profileId: string, mediaFileId: string): Promise<boolean> {
		const { runtime } = this.dependencies;
		const profileSessions = runtime.listSessionsForProfile(profileId);
		if (profileSessions.length === 0) return false;

		const summaries = await liveSessionsRepository.findMediaSummaries([
			mediaFileId,
			...profileSessions.map((session) => session.mediaFileId),
		]);
		const titleOf = new Map(summaries.map((summary) => [summary.mediaFileId, summary.metadataId]));
		const older = findSameTitleSession(profileSessions, titleOf, mediaFileId);
		if (!older) return false;

		await runtime.releaseSession(older.sessionId, "superseded-by-same-title");

		return true;
	}

	private async createPlaybackSessionInternal(
		fileId: string,
		capabilitiesQuery: PlaybackSessionInput,
		profileId: string,
		userId?: string,
	): Promise<SessionWithSegmentModes> {
		return await runSafely(this, "createPlaybackSession", async () => {
			const { runtime } = this.dependencies;
			this.dependencies.assertEnvironment();
			assertSafeId(fileId);

			const selected = await this.selectPlayback(fileId, profileId, capabilitiesQuery);
			const { decision } = selected;

			this.logger.info(`Playback decision: ${decision.mode}`, {
				fileId,
				reason: decision.reason,
				videoTranscode: decision.videoTranscode,
				audioTranscode: decision.audioTranscode,
			});

			const sessionId = crypto.randomUUID();
			// Authorize before any slot is reserved: a plugin refusal must not hold a
			// stream or software-transcode slot while it unwinds.
			await this.dependencies.authorizePlayback({
				sessionId,
				mediaFileId: selected.file.id,
				profileId,
				userId: userId ?? "",
			});
			const softwareTranscode = usesSoftwareVideoEncode(decision, getEffectiveHwaccel().type);
			const softwareLimit = softwareTranscode ? resolveSoftwareTranscodeLimit() : 0;
			if (softwareTranscode && !runtime.tryReserveSoftwareTranscode(sessionId, softwareLimit)) {
				throw new DomainError("too_many_requests", "Concurrent software transcode limit reached. Try again when another stream ends.", {
					code: "stream.transcode_limit_reached",
					params: { limit: softwareLimit, retryAfterSeconds: serverConstants.stream.sessionLimitRetryAfterSeconds },
				});
			}

			try {
				return await this.createSessionEntity({ sessionId, profileId, userId, selected });
			} finally {
				// Registration turns the reservation into an active session; on any
				// earlier failure this drops the pending slot.
				if (softwareTranscode) runtime.releaseSoftwareTranscode(sessionId);
			}
		});
	}

	/**
	 * Creates the session row, operation and enqueue after the software-transcode
	 * slot was reserved. One entity spans the whole viewing: later seeks restart
	 * FFmpeg inside it instead of recreating it.
	 */
	private async createSessionEntity({
		sessionId,
		profileId,
		userId,
		selected,
	}: {
		sessionId: string;
		profileId: string;
		userId: string | undefined;
		selected: Awaited<ReturnType<SessionLifecycleService["selectPlayback"]>>;
	}): Promise<SessionWithSegmentModes> {
		const { runtime, publisher } = this.dependencies;
		const { file, decision, videoCodec, audioStream, subtitle, playbackPreferences, segmentModes } = selected;
		// awaits: sequential — the queue is resolved from the reserved session's title before any stream side effect
		await this.reserveSlot(sessionId, profileId, file.id, userId);
		const queue = await episodeQueueService.getSessionQueue(file.metadataId, file.episodeId, profileId);

		let createdOperationId: string | undefined;
		try {
			runtime.registerSession(sessionId, {
				mediaFileId: file.id,
				profileId,
				decision,
				inputPath: file.filePath,
				durationMs: isNullish(file.duration) ? null : file.duration * 1000,
			});

			// awaits: sequential — the runtime is prepared before the operation is created
			await runtime.prepareSession(sessionId);
			const operation = await workerService.createOperation({
				type: "streaming-session",
				reference: { type: "media-file", id: file.id },
			});

			createdOperationId = operation.id;
			const task = await this.dependencies.enqueueStreamInit(
				{ sessionId, mediaFileId: file.id, filePath: file.filePath, decision },
				{ operationId: operation.id },
			);

			if (!task.operationId)
				throw new DomainError("internal", "Streaming operation was not attached to its task", { code: "stream.start_failed" });

			runtime.setSessionOperation(sessionId, task.operationId);

			publisher({
				sessionId,
				userId,
				profileId,
				mediaFileId: file.id,
				mode: decision.mode,
				videoCodec,
				audioCodec: audioStream?.codecName ?? null,
				videoBitrateKbps: decision.videoBitrateKbps ?? (file.bitRate ? Math.round(file.bitRate / 1000) : null),
				audioStreamIndex: audioStream?.index ?? null,
				startedAt: new Date().toISOString(),
			});

			return {
				operationId: task.operationId,
				mode: decision.mode,
				sessionId,
				reasons: decision.reasons ?? { video: { code: "unknown" }, audio: { code: "unknown" } },
				hdrStatus: decision.hdrStatus,
				segmentModes,
				queue,
				audioStreamIndex: audioStream?.index ?? null,
				...subtitleFields(subtitle, playbackPreferences),
				heartbeatIntervalMs: serverConstants.stream.heartbeatIntervalMs,
			};
		} catch (error) {
			if (createdOperationId) await workerService.removeOperation(createdOperationId);

			runtime.releaseSessionReservation(sessionId);
			await runtime.discardSession(sessionId);
			throw error;
		}
	}

	/** Loads the file and the viewer's saved state, then picks the decision, codecs and tracks to play with. */
	private async selectPlayback(fileId: string, profileId: string, capabilitiesQuery: PlaybackSessionInput) {
		const preferences = await profilePreferencesRepository.getEffective({ profileId });
		const segmentModes = resolveSegmentModes(preferences);
		const thresholdSeconds = preferences.continueWatchingMinutes * 60;
		const sessionData = await mediaRepository.findPlaybackSessionData(fileId, profileId, thresholdSeconds);
		assertFound(sessionData, "MediaFile", fileId);

		const { file } = sessionData;
		if (!file.isEnabled) {
			throw new DomainError("forbidden", "This media file is disabled and cannot be played", { code: "media_file.disabled" });
		}

		const capabilities = parseCapabilities(capabilitiesQuery);
		const smartSelectionEnabled = systemSettingsStore.get("stream.smartAudioTrackSelection");
		const existingProgress = sessionData.existingProgress;
		const hasActiveProgress =
			existingProgress !== undefined && !existingProgress.completed && (existingProgress.position ?? 0) >= thresholdSeconds;
		const hasActiveTitleProgress = hasActiveProgress || sessionData.titleHasActiveProgress;
		const perTitlePreferences = hasActiveTitleProgress ? sessionData.perTitlePreferences : null;

		return {
			file,
			segmentModes,
			...resolveSessionSelection({
				file,
				preferences,
				perTitlePreferences,
				capabilitiesQuery,
				capabilities,
				smartSelectionEnabled,
				savedAudioStreamIndex: existingProgress?.audioStreamIndex,
				savedSubtitleId: existingProgress?.subtitleId,
				hasActiveProgress,
				hasActiveTitleProgress,
			}),
		};
	}
}

/** The subtitle fields of a created session. */
function subtitleFields(subtitle: PlaybackSelection["subtitle"], playbackPreferences: PlaybackSelection["playbackPreferences"]) {
	return {
		subtitleLanguage: playbackPreferences.subtitleLanguage,
		subtitlesEnabled: playbackPreferences.subtitlesEnabled,
		forcedSubtitlesOnly: playbackPreferences.forcedSubtitlesOnly,
		subtitleId: subtitle?.id ?? null,
		subtitleStreamIndex: subtitle?.streamIndex ?? null,
		subtitleType: subtitle?.type ?? null,
	};
}

export const sessionLifecycleService = new SessionLifecycleService();
