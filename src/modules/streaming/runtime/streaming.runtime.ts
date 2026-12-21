import type { MyPlaybackSessionsResponse } from "@reelvault/sdk/common";

import { realtimeService } from "@/modules/realtime/realtime.service";
import { liveSessionsRepository } from "@/repositories/playback/live-sessions.repository";
import { pluginEventBus } from "@/system/extensions/plugin.events";
import { toMap } from "@/utils/array/array.utils";
import { detach, detachCatching } from "@/utils/async/promise.utils";
import { createLogger } from "@/utils/logging/logger.utils";
import { workerService } from "@/workers/worker.service";

import { endedSessionHistory } from "./ended-session.history";
import { recordInterruptedSession } from "./interrupted-session.recorder";
import { streamingManager } from "./streaming.manager";

const logger = createLogger("StreamingRuntime");

let lifecycleRegistered = false;

/**
 * Configures the streaming manager lifecycle callbacks once, at boot. Callback
 * bodies dereference their imports lazily, so this module can never hit a TDZ
 * in an import cycle.
 */
export function registerStreamingLifecycle(): void {
	if (lifecycleRegistered) return;

	lifecycleRegistered = true;
	streamingManager.configureLifecycleCallbacks({
		cancelOperation: async (operationId) => await workerService.cancelOperation(operationId),
		onSessionStarted: ({ sessionId, mediaFileId, profileId }) => {
			pluginEventBus.publish("playback.session.started", { sessionId, mediaFileId });
			// Per-session/per-profile, not a global broadcast — other users must
			// not receive session ids or media ids. Administrators get the same
			// frame on the admin room so their session pages update live.
			const payload = { sessionId, mediaFileId };
			realtimeService.sendToProfile(profileId, "playback:session:started", payload);
			realtimeService.broadcastToAdmins("playback:session:started", payload);
		},
		onSessionEnded: ({
			sessionId,
			mediaFileId,
			profileId,
			reason,
			startedAt,
			operationId,
			playedSeconds,
			furthestPositionSeconds,
			durationSeconds,
		}) => {
			endedSessionHistory.record({ sessionId, mediaFileId, profileId, reason, startedAt, operationId, endedAt: Date.now() });
			detach(
				recordInterruptedSession({ mediaFileId, profileId, reason, startedAt, playedSeconds, furthestPositionSeconds, durationSeconds }),
			);
			// The session has already committed its final progress; the session id
			// guards against a repeated end writing a second terminal event.
			detachCatching(
				(async () => {
					const { playbackEventsService } = await import("@/services/playback/events/playback-events.service");

					await playbackEventsService.recordSessionEnd({
						sessionId,
						profileId,
						mediaFileId,
						position: furthestPositionSeconds,
						duration: durationSeconds,
					});
				})(),
				(error) => logger.error("Failed to record the terminal playback event", error, { sessionId }),
			);
			pluginEventBus.publish("playback.session.ended", { sessionId, mediaFileId, reason });
			if (pluginEventBus.hasSubscribers("playback.lifecycle.stopped")) {
				pluginEventBus.publish("playback.lifecycle.stopped", {
					sessionId,
					mediaFileId,
					reason,
					stoppedAt: new Date().toISOString(),
				});
			}
			const endedPayload = { sessionId, mediaFileId, reason };
			realtimeService.sendToProfile(profileId, "playback:session:ended", endedPayload);
			realtimeService.broadcastToAdmins("playback:session:ended", endedPayload);
			realtimeService.dropPlaybackSession(sessionId);
		},
	});
}

/** Active playback sessions owned by one profile, with media titles (remote-control page). */
export async function listMinePlaybackSessions(profileId: string | undefined): Promise<MyPlaybackSessionsResponse> {
	if (!profileId) return { data: [] };

	const sessions = streamingManager.listSessionsForProfile(profileId);
	if (sessions.length === 0) return { data: [] };

	const mediaSummaries = await liveSessionsRepository.findMediaSummaries(sessions.map((session) => session.mediaFileId));
	const mediaMap = toMap(mediaSummaries, (media) => media.mediaFileId);

	return {
		data: sessions.map((session) => {
			const media = mediaMap.get(session.mediaFileId);

			return {
				sessionId: session.sessionId,
				mediaFileId: session.mediaFileId,
				title: media?.title ?? null,
				type: media?.type ?? null,
				posterImageId: media?.posterImageId ?? null,
				posterImageUpdatedAt: media?.posterImageUpdatedAt?.toISOString() ?? null,
				mode: session.mode,
				state: session.state,
				startedAtMs: session.startedAt,
				lastActivityMs: session.lastActivity,
				positionSeconds: session.lastPositionSeconds ?? null,
				durationSeconds: media?.duration ?? null,
				paused: session.lastPaused ?? null,
				metadataId: media?.metadataId ?? null,
				releaseDate: media?.releaseDate ?? null,
				bitRate: media?.bitRate ?? null,
				episodeTitle: media?.episodeTitle ?? null,
				episodeNumber: media?.episodeNumber ?? null,
				seasonNumber: media?.seasonNumber ?? null,
			};
		}),
	};
}
