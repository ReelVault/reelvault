import { daysAgo } from "@/config/server/server.constants";
import { playbackEventsRepository } from "@/repositories/playback-events.repository";

/**
 * Read API for the future history export and title-page history section. The
 * daily cleanup also uses it to apply the configured event retention.
 */
export const playbackEventsService = {
	listByProfile: playbackEventsRepository.listByProfile,
	listByTitle: playbackEventsRepository.listByTitle,
	count: playbackEventsRepository.count,

	/** 0 keeps every event; a positive day count prunes older rows. */
	async applyRetention(retentionDays: number): Promise<number> {
		if (retentionDays <= 0) return 0;

		return await playbackEventsRepository.pruneOlderThan(daysAgo(retentionDays));
	},
};
