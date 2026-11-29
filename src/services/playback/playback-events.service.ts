import { daysAgo } from "@/config/server/server.constants";
import { isCompleted, normalizePlaybackPosition } from "@/modules/streaming/utils/playback-position.utils";
import { playbackRepository } from "@/repositories/playback.repository";
import { playbackEventsRepository } from "@/repositories/playback-events.repository";
import { unitOfWorkRepository } from "@/repositories/unit-of-work.repository";

export interface PlaybackSessionEnd {
	sessionId: string;
	profileId: string;
	mediaFileId: string;
	position: number;
	duration: number | null;
	isAutomated?: boolean | undefined;
}

/**
 * Read API for the future history export and title-page history section. The
 * daily cleanup also uses it to apply the configured event retention, and the
 * session lifecycle uses it to record the terminal event of an ended session.
 */
export const playbackEventsService = {
	listByProfile: playbackEventsRepository.listByProfile,
	listByTitle: playbackEventsRepository.listByTitle,
	count: playbackEventsRepository.count,

	/**
	 * Records the one terminal event of a session that ended without a progress
	 * write carrying completion. The session id is the idempotency guard: a stop
	 * that is reported twice (or after a completion was already written) adds
	 * nothing. A title that reached the completion line leaves `complete`, not
	 * both kinds.
	 */
	async recordSessionEnd(input: PlaybackSessionEnd): Promise<void> {
		const mediaFile = await playbackRepository.findMediaFileWithMetadata(input.mediaFileId);
		if (!mediaFile) return;

		const duration = input.duration ?? 0;
		const position = normalizePlaybackPosition(input.position, duration);
		const eventKind = isCompleted(position, duration) ? "complete" : "stop";

		await unitOfWorkRepository.run(async (tx) => {
			// Check and insert in one transaction: two end reports for a session, or
			// a completion written concurrently, cannot produce a second event.
			if (await playbackEventsRepository.hasTerminalEvent(input.sessionId, tx)) return;

			await playbackEventsRepository.insert(
				{
					profileId: input.profileId,
					mediaFileId: input.mediaFileId,
					metadataId: mediaFile.metadataId,
					sessionId: input.sessionId,
					eventKind,
					position,
					duration,
					isAutomated: input.isAutomated ?? false,
				},
				tx,
			);
		});
	},

	/** 0 keeps every event; a positive day count prunes older rows. */
	async applyRetention(retentionDays: number): Promise<number> {
		if (retentionDays <= 0) return 0;

		return await playbackEventsRepository.pruneOlderThan(daysAgo(retentionDays));
	},
};
