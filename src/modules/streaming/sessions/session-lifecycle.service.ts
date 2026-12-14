import type { PlaybackDecision, PlaybackSession } from "@reelvault/sdk/common";
import { systemSettingsStore } from "@/config/system-settings.store";
import { getEffectiveHwaccel } from "@/integrations/ffmpeg/capabilities/ffmpeg.capabilities";
import { assertFFMpegAvailable } from "@/integrations/ffmpeg/ffmpeg.environment";
import { needsAudioStartOffset, probeAudioStartOffsets } from "@/modules/streaming/decisions/audio-start-offset.resolver";
import type { HdrStatus } from "@/modules/streaming/decisions/playback-decision.resolver";
import type { NetworkQualityProfile } from "@/modules/streaming/decisions/quality-profile.resolver";
import { resolveSegmentModes, type SegmentModes } from "@/modules/streaming/decisions/segment-decision.resolver";
import { resolveSessionSelection } from "@/modules/streaming/decisions/session-selection.resolver";
import { resolveSoftwareTranscodeLimit, usesSoftwareVideoEncode } from "@/modules/streaming/ffmpeg/software-fallback.policy";
import type { SessionAccessInfo, SessionContext } from "@/modules/streaming/runtime/session-state/session.store";
import { subtitleFields, toPlaybackSession } from "@/modules/streaming/runtime/session-views.mapper";
import type { StreamInitData } from "@/modules/streaming/runtime/stream.initializer";
import { streamingManager as streamingRuntimeService } from "@/modules/streaming/runtime/streaming.manager";
import type {
	CreatePlaybackSessionWithHdr,
	PlaybackSessionInput,
	SessionReleaseOutcome,
	StreamingSession,
	TerminatedSessionEntry,
} from "@/modules/streaming/streaming.types";
import { selectDefaultOrFirstStream } from "@/modules/streaming/utils/stream-selection.utils";
import { mediaRepository } from "@/repositories/media/media-files/media-files.repository";
import { liveSessionsRepository } from "@/repositories/playback/live-sessions.repository";
import { profilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";
import { episodeQueueService, type SessionQueue } from "@/services/playback/queue/episode-queue.service";
import { resolveProfilePolicy } from "@/services/users/profiles/profile-policy.service";
import { pluginPlaybackBus } from "@/system/extensions/plugin.playback";
import { detachCatching } from "@/utils/async/promise.utils";
import { assertFound, DomainError } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";
import { isNullish } from "@/utils/types/type.utils";
import { enqueueStreamInit } from "@/workers/definitions/streaming/stream-initialization.worker";
import { workerService } from "@/workers/worker.service";
import { fingerprintPlaybackSession, PlaybackSessionIdempotencyRegistry } from "./playback-session.registry";
import { SessionCreationGuard } from "./session-creation.guard";
import { hasSessionStartedSubscribers, type PlaybackSessionStartedEvent, publishSessionStarted } from "./session-events.publisher";
import { findSameTitleSession } from "./session-reclaim.resolver";
import { assertSafeId, parseCapabilities, toPlaybackSessionInput } from "./session-request.mapper";
import { applySwitchOverrides, type PlaybackSwitchRequest, switchSignature } from "./session-switch.resolver";
import { isAdminTerminationReason, resolveSessionAccess } from "./stream-access.guard";
import { applyBeforeStreamInit } from "./stream-init.hooks";

export type SessionWithSegmentModes = PlaybackSession & { segmentModes: SegmentModes; queue: SessionQueue; hdrStatus: HdrStatus };

/** A replacement session plus the fields the player needs to reload HLS at the same position. */
export type SwitchedPlaybackSession = SessionWithSegmentModes & {
	playlistUrl: string;
	positionSeconds: number;
	replacedSessionId: string;
};

export interface SessionLifecycleRuntime {
	isProfileTerminatedRecently(profileId: string, mediaFileId: string, windowMs?: number): { reason: string } | null;
	getActiveSessions(): number;
	getSessionAccess(sessionId: string): SessionAccessInfo | undefined;
	getSessionState(sessionId: string): { state: "creating" | "active" | "ending"; generation: number } | undefined;
	getSessionPosition(sessionId: string): number;
	getSessionContext(sessionId: string): SessionContext | undefined;
	setSessionContext(sessionId: string, context: SessionContext): void;
	getSession(sessionId: string): StreamingSession | undefined;
	waitForPlaylist(sessionId: string): Promise<void>;
	releaseSession(sessionId: string, reason: string): Promise<SessionReleaseOutcome>;
	listSessionsForProfile(profileId: string): Array<{ sessionId: string; mediaFileId: string }>;
	getTerminatedSession(sessionId: string): TerminatedSessionEntry | undefined;
	reserveSession(sessionId: string, userId?: string, excludeSessionId?: string): boolean;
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
	/** Defers teardown of the replaced session so in-flight segment requests can drain. */
	scheduleGraceRelease(sessionId: string, delayMs: number, release: () => Promise<unknown>): void;
}

/** The session's boundaries: the stream-init enqueue, the live ffmpeg runtime, the plugin publish and the ffmpeg check. */
export interface ServiceDependencies {
	enqueueStreamInit: (data: StreamInitData, options?: { operationId?: string | undefined }) => Promise<{ operationId?: string | null }>;
	runtime: SessionLifecycleRuntime;
	publisher: (event: PlaybackSessionStartedEvent) => void;
	hasSessionStartedSubscribers: () => boolean;
	assertEnvironment: typeof assertFFMpegAvailable;
	authorizePlayback: typeof pluginPlaybackBus.authorize;
	resolvePolicy: typeof resolveProfilePolicy;
}

const defaultDependencies: ServiceDependencies = {
	enqueueStreamInit: (data, options) => enqueueStreamInit(data, options),
	runtime: streamingRuntimeService,
	publisher: publishSessionStarted,
	hasSessionStartedSubscribers,
	assertEnvironment: assertFFMpegAvailable,
	authorizePlayback: (context) => pluginPlaybackBus.authorize(context),
	resolvePolicy: (profileId) => resolveProfilePolicy(profileId),
};

export class SessionLifecycleService {
	readonly serviceName = "SessionLifecycleService";
	readonly logger = createLogger("SessionLifecycleService");

	private readonly playbackSessionIdempotency = new PlaybackSessionIdempotencyRegistry<SessionWithSegmentModes>();
	private readonly switchIdempotency = new PlaybackSessionIdempotencyRegistry<SwitchedPlaybackSession>();
	private readonly creationGuard = new SessionCreationGuard();
	private readonly dependencies: ServiceDependencies;

	constructor(dependencies: ServiceDependencies = defaultDependencies) {
		this.dependencies = dependencies;
	}

	async createPlaybackSession(
		body: CreatePlaybackSessionWithHdr,
		profileId: string | undefined,
		idempotencyKey: string,
		caller?: { userId?: string | undefined; network?: NetworkQualityProfile | undefined; authSessionId?: string | undefined },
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

			return await this.createPlaybackSessionInternal(body.mediaFileId, toPlaybackSessionInput(body, caller?.network), profileId, caller);
		});
	}

	/**
	 * DEC-07: reload HLS from the current position with a new decision. The
	 * replacement reserves its slot first; the old session is released only
	 * after the new manifest is playable, then after a grace period so in-flight
	 * segment requests can drain. A failure before that point keeps the old
	 * session and rolls back every slot the replacement took.
	 */
	async switchPlaybackSession(
		sessionId: string,
		request: PlaybackSwitchRequest,
		profileId: string | undefined,
		idempotencyKeyHeader?: string,
		caller?: { userId?: string | undefined; authSessionId?: string | undefined },
	): Promise<SwitchedPlaybackSession> {
		if (!systemSettingsStore.get("playback.liveSwitchEnabled")) {
			throw new DomainError("forbidden", "Live quality and track switching is disabled", {
				code: "stream.live_switch_disabled",
				params: { key: "playback.liveSwitchEnabled" },
			});
		}
		if (!profileId)
			throw new DomainError("unauthorized", "An active profile is required to switch a streaming session", {
				code: "auth.profile_required",
			});
		assertSafeId(sessionId, "sessionId");

		const idempotencyBody = {
			sessionId,
			maxBitrateKbps: request.maxBitrateKbps,
			audioStreamIndex: request.audioStreamIndex,
			subtitleId: request.subtitleId === null ? "off" : request.subtitleId,
		};
		const idempotencyKey = idempotencyKeyHeader ?? fingerprintPlaybackSession(idempotencyBody);

		return await this.switchIdempotency.execute(
			profileId,
			idempotencyKey,
			idempotencyBody,
			async () => await this.performSwitch(sessionId, request, profileId, caller),
		);
	}

	/** Validates the live session, resolves the new decision and swaps the stream without touching the old one first. */
	private async performSwitch(
		sessionId: string,
		request: PlaybackSwitchRequest,
		profileId: string,
		caller: { userId?: string | undefined; authSessionId?: string | undefined } | undefined,
	): Promise<SwitchedPlaybackSession> {
		const { runtime } = this.dependencies;
		const state = runtime.getSessionState(sessionId);
		if (!state) throw new DomainError("not_found", `Playback session not found: ${sessionId}`, { code: "stream.session_not_found" });
		if (state.state !== "active")
			throw new DomainError("conflict", `Playback session is not active: ${sessionId}`, { code: "stream.session_not_active" });

		const access = runtime.getSessionAccess(sessionId);
		const context = runtime.getSessionContext(sessionId);
		if (!(access && context))
			throw new DomainError("internal", `Playback session has no switch context: ${sessionId}`, {
				code: "stream.switch_context_missing",
			});

		const switchedInput = applySwitchOverrides(context.input, request);
		const initial = await this.selectPlayback(access.mediaFileId, profileId, switchedInput);
		// Runs before the replacement is authorized or any slot is reserved, so a plugin refusal leaves the live session untouched.
		const { selected, input } = await applyBeforeStreamInit(initial, { profileId, input: switchedInput }, (query, options) =>
			this.selectPlayback(access.mediaFileId, profileId, query, options),
		);
		const position = runtime.getSessionPosition(sessionId);
		const targetPosition =
			selected.file.duration && Number.isFinite(selected.file.duration)
				? Math.min(Math.max(0, position), selected.file.duration)
				: Math.max(0, position);
		const signature = switchSignature(selected.decision, selected.audioStream?.index, selected.subtitle?.id);
		if (signature === context.signature)
			throw new DomainError("conflict", "Requested quality and tracks are already active", { code: "stream.switch_noop" });

		const replacementId = crypto.randomUUID();
		const replacementUserId = context.userId ?? caller?.userId;
		// The replacement is authorized and its encoder slot reserved before
		// the old session is touched — a refusal leaves playback uninterrupted.
		const softwareTranscode = await this.authorizeAndReserveSoftware(
			replacementId,
			access.mediaFileId,
			selected.decision,
			profileId,
			replacementUserId,
		);
		let created = false;
		try {
			const replacement = await this.createSessionEntity({
				sessionId: replacementId,
				profileId,
				// The replacement continues the same viewing under the same sign-in, so ending that sign-in still ends the switched stream.
				caller: { userId: replacementUserId, authSessionId: context.authSessionId ?? caller?.authSessionId },
				input,
				selected,
				startTime: targetPosition,
				preserveSessionId: sessionId,
			});
			created = true;
			await runtime.waitForPlaylist(replacementId);
			runtime.scheduleGraceRelease(sessionId, systemSettingsStore.get("stream.switchReleaseGraceMs"), async () => {
				await runtime.releaseSession(sessionId, "superseded-by-switch");
			});

			return {
				...replacement,
				playlistUrl: `/v1/playback-sessions/${replacementId}/playlist`,
				positionSeconds: targetPosition,
				replacedSessionId: sessionId,
			};
		} catch (error) {
			// A failure after creation (playlist never arrived) must not strand a
			// second live stream; the old session was never touched.
			if (created) await runtime.releaseSession(replacementId, "switch_failed");
			if (error instanceof DomainError) throw error;

			throw new DomainError("internal", `Playback switch failed for ${sessionId}`, {
				cause: error,
				code: "stream.switch_failed",
			});
		} finally {
			if (softwareTranscode) runtime.releaseSoftwareTranscode(replacementId);
		}
	}

	getActiveSessions(): number {
		return this.dependencies.runtime.getActiveSessions();
	}

	getSessionAccess(sessionId: string): SessionAccessInfo | undefined {
		assertSafeId(sessionId, "sessionId");

		return this.dependencies.runtime.getSessionAccess(sessionId);
	}

	/** The session as creation answered it, from the stored session and context; undefined while ending or before its operation attaches. */
	getPlaybackSessionById(sessionId: string, fields?: string): PlaybackSession | undefined {
		const session = this.dependencies.runtime.getSession(sessionId);
		const context = this.dependencies.runtime.getSessionContext(sessionId);

		return session && context ? toPlaybackSession(session, context, fields) : undefined;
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
	private async reserveSlot(
		sessionId: string,
		profileId: string,
		mediaFileId: string,
		userId?: string,
		preserveSessionId?: string,
	): Promise<void> {
		const { runtime } = this.dependencies;
		if (runtime.reserveSession(sessionId, userId, preserveSessionId)) return;
		if (
			(await this.reclaimSameTitleSession(profileId, mediaFileId, preserveSessionId)) &&
			runtime.reserveSession(sessionId, userId, preserveSessionId)
		)
			return;

		const { scope, limit, active } = runtime.explainCapacityLimit(userId);
		// A full slot is a conflict with the current stream state (409), so clients retry it. 429 stays reserved for request-rate limits.
		throw new DomainError("conflict", "Concurrent streaming session limit reached. Try again when another stream ends.", {
			code: "stream.limit_reached",
			params: { scope, limit, active, retryAfterSeconds: systemSettingsStore.get("stream.sessionLimitRetryAfterSeconds") },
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
	private async reclaimSameTitleSession(profileId: string, mediaFileId: string, preserveSessionId?: string): Promise<boolean> {
		const { runtime } = this.dependencies;
		const profileSessions = runtime.listSessionsForProfile(profileId).filter((session) => session.sessionId !== preserveSessionId);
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

	/**
	 * The core profile block, plugin authorization and the software-encoder slot
	 * must all happen before a slot is reserved, so a refusal never unwinds a live
	 * stream. Returns whether a software slot was taken (safe to release after register).
	 */
	private async authorizeAndReserveSoftware(
		sessionId: string,
		fileId: string,
		decision: PlaybackDecision,
		profileId: string,
		userId: string | undefined,
	): Promise<boolean> {
		const policy = await this.dependencies.resolvePolicy(profileId);
		if (policy.blockPlayback)
			throw new DomainError("forbidden", "Playback is not available for this profile", { code: "profile.playback_blocked" });

		await this.dependencies.authorizePlayback({ sessionId, mediaFileId: fileId, profileId, userId: userId ?? "" });
		if (!usesSoftwareVideoEncode(decision, getEffectiveHwaccel().type)) return false;

		const limit = resolveSoftwareTranscodeLimit();
		if (!this.dependencies.runtime.tryReserveSoftwareTranscode(sessionId, limit)) {
			throw new DomainError("conflict", "Concurrent software transcode limit reached. Try again when another stream ends.", {
				code: "stream.transcode_limit_reached",
				params: { limit, retryAfterSeconds: systemSettingsStore.get("stream.sessionLimitRetryAfterSeconds") },
			});
		}

		return true;
	}

	private async createPlaybackSessionInternal(
		fileId: string,
		capabilitiesQuery: PlaybackSessionInput,
		profileId: string,
		caller: { userId?: string | undefined; authSessionId?: string | undefined } | undefined,
	): Promise<SessionWithSegmentModes> {
		return await runSafely(this, "createPlaybackSession", async () => {
			const { runtime } = this.dependencies;
			this.dependencies.assertEnvironment();
			assertSafeId(fileId);

			const initial = await this.selectPlayback(fileId, profileId, capabilitiesQuery);
			// Runs before any slot is reserved, so a plugin refusal never holds a stream or software-transcode slot.
			const { selected, input } = await applyBeforeStreamInit(initial, { profileId, input: capabilitiesQuery }, (query, options) =>
				this.selectPlayback(fileId, profileId, query, options),
			);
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
			const softwareTranscode = await this.authorizeAndReserveSoftware(sessionId, selected.file.id, decision, profileId, caller?.userId);

			try {
				return await this.createSessionEntity({ sessionId, profileId, caller, input, selected });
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
		caller,
		input,
		selected,
		startTime = 0,
		preserveSessionId,
	}: {
		sessionId: string;
		profileId: string;
		caller: { userId?: string | undefined; authSessionId?: string | undefined } | undefined;
		input: PlaybackSessionInput;
		selected: Awaited<ReturnType<SessionLifecycleService["selectPlayback"]>>;
		startTime?: number | undefined;
		preserveSessionId?: string | undefined;
	}): Promise<SessionWithSegmentModes> {
		const { runtime, publisher, hasSessionStartedSubscribers: hasStartedSubscribers } = this.dependencies;
		const { file, decision, videoCodec, audioStream, subtitle, playbackPreferences, segmentModes } = selected;
		const selection = subtitleFields(subtitle, playbackPreferences);
		const signature = switchSignature(decision, audioStream?.index, subtitle?.id);
		const { userId, authSessionId } = caller ?? {};
		// awaits: sequential — the queue is resolved from the reserved session's title before any stream side effect
		await this.reserveSlot(sessionId, profileId, file.id, userId, preserveSessionId);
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
			// A switch rebuilds the decision from the original client capabilities;
			// keeping them lets another switch reuse the same negotiation. The
			// selection is stored verbatim so a later read answers the same tracks
			// creation negotiated (a switch stores its replacement's selection here too).
			runtime.setSessionContext(sessionId, { userId, authSessionId, input, signature, ...selection });

			// awaits: sequential — the runtime is prepared before the operation is created
			await runtime.prepareSession(sessionId);
			const operation = await workerService.createOperation({
				type: "streaming-session",
				reference: { type: "media-file", id: file.id },
			});

			createdOperationId = operation.id;
			const task = await this.dependencies.enqueueStreamInit(
				{
					sessionId,
					mediaFileId: file.id,
					filePath: file.filePath,
					decision,
					...(startTime > 0 ? { startTime } : {}),
					...(preserveSessionId ? { excludeSessionId: preserveSessionId } : {}),
				},
				{ operationId: operation.id },
			);

			if (!task.operationId)
				throw new DomainError("internal", "Streaming operation was not attached to its task", { code: "stream.start_failed" });

			runtime.setSessionOperation(sessionId, task.operationId);
			runtime.setSessionContext(sessionId, { userId, authSessionId, input, signature, ...selection, operationId: task.operationId });

			if (hasStartedSubscribers()) {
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
			}

			return {
				operationId: task.operationId,
				mode: decision.mode,
				sessionId,
				reasons: decision.reasons ?? { video: { code: "unknown" }, audio: { code: "unknown" } },
				hdrStatus: decision.hdrStatus,
				segmentModes,
				queue,
				audioStreamIndex: audioStream?.index ?? null,
				...selection,
				heartbeatIntervalMs: systemSettingsStore.get("stream.heartbeatIntervalMs"),
			};
		} catch (error) {
			if (createdOperationId) await workerService.removeOperation(createdOperationId);

			runtime.releaseSessionReservation(sessionId);
			await runtime.discardSession(sessionId);
			throw error;
		}
	}

	/** Loads the file and the viewer's saved state, then picks the decision, codecs and tracks to play with. */
	private async selectPlayback(
		fileId: string,
		profileId: string,
		capabilitiesQuery: PlaybackSessionInput,
		options: { forceTranscode?: boolean | undefined } = {},
	) {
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

		const audioStreams = await withAudioStartOffsets(file, file.audioStreams);

		return {
			file,
			segmentModes,
			...resolveSessionSelection({
				file: { ...file, audioStreams },
				preferences,
				perTitlePreferences,
				capabilitiesQuery,
				capabilities,
				smartSelectionEnabled,
				savedAudioStreamIndex: existingProgress?.audioStreamIndex,
				savedSubtitleId: existingProgress?.subtitleId,
				hasActiveProgress,
				hasActiveTitleProgress,
				forceTranscode: options.forceTranscode,
			}),
		};
	}
}

/** Adds each AC3-family track's start offset, which decides whether it can be remuxed; other files are not probed. */
async function withAudioStartOffsets<T extends { index: number; codecName: string }>(
	file: { filePath: string; videoStreams: ReadonlyArray<{ index: number; isDefault: boolean }> },
	audioStreams: readonly T[],
): Promise<Array<T & { startOffsetSeconds?: number }>> {
	const needy = audioStreams.filter((stream) => needsAudioStartOffset([stream.codecName]));
	const video = selectDefaultOrFirstStream(file.videoStreams);
	if (needy.length === 0 || !video) return [...audioStreams];

	const offsets = await probeAudioStartOffsets(
		file.filePath,
		video.index,
		needy.map((stream) => stream.index),
	);

	return audioStreams.map((stream) => {
		const offset = offsets.get(stream.index);

		return offset === undefined ? stream : { ...stream, startOffsetSeconds: offset };
	});
}

export const sessionLifecycleService = new SessionLifecycleService();
