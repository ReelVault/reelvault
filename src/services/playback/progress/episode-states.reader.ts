import type { EpisodeState } from "@reelvault/sdk/common";
import { playbackRepository } from "@/repositories/playback/playback.repository";
import { computePlaybackProgress } from "@/services/playback/progress/playback-progress.aggregator";
import { episodeStateFromItem } from "@/services/playback/progress/playback-progress.service";
import { unique } from "@/utils/array/array.utils";
import { assertFound, assertProfileId } from "@/utils/errors/domain.errors";

/**
 * Watch state of many episodes at once: one whole-title read per distinct title
 * instead of the per-episode read `getEpisodeState` runs.
 */
export async function getEpisodeStates(
	items: ReadonlyArray<{ episodeId: string; seasonId: string }>,
	profileId?: string,
): Promise<Map<string, EpisodeState>> {
	const states = new Map<string, EpisodeState>();
	if (profileId === undefined || items.length === 0) {
		for (const item of items) states.set(item.episodeId, { status: "unwatched", progressPercent: null });

		return states;
	}

	assertProfileId(profileId);
	const seasons = await playbackRepository.findSeasonsMetadataIds(unique(items.map((item) => item.seasonId)));
	const metadataBySeason = new Map(seasons.map((season) => [season.id, season.metadataId]));
	const progressByMetadata = new Map(
		await Promise.all(
			unique(seasons.map((season) => season.metadataId)).map(async (metadataId) => {
				const data = await playbackRepository.findPlaybackProgressAndSmartPlayData(metadataId, profileId);
				assertFound(data, "Metadata", metadataId);

				return [metadataId, computePlaybackProgress(data)] as const;
			}),
		),
	);

	for (const item of items) {
		const metadataId = metadataBySeason.get(item.seasonId);
		const progress = metadataId === undefined ? undefined : progressByMetadata.get(metadataId);
		states.set(item.episodeId, episodeStateFromItem(progress?.episodes[item.episodeId]));
	}

	return states;
}
