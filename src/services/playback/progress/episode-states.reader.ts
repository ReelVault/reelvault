import type { EpisodeState } from "@reelvault/sdk/common";

import { playbackRepository } from "@/repositories/playback/playback.repository";
import type { EpisodeProgressBatchRow } from "@/repositories/playback/progress.repository";
import { computePlaybackProgress } from "@/services/playback/progress/playback-progress.aggregator";
import { episodeStateFromItem, sharesLatestUpdatedAt } from "@/services/playback/progress/playback-progress.service";
import { getPlaybackItemStatus } from "@/services/playback/progress/playback-status.utils";
import { groupBy, unique } from "@/utils/array/array.utils";
import { assertFound, assertProfileId } from "@/utils/errors/domain.errors";

/** The lean rows of one episode under the title its item asked about: rows of an episode belonging to another title never count. */
function leanRowsFor(
	rowsByEpisode: ReadonlyMap<string, EpisodeProgressBatchRow[]>,
	episodeId: string,
	metadataId: string,
): EpisodeProgressBatchRow[] {
	return (rowsByEpisode.get(episodeId) ?? []).filter((row) => row.metadataId === metadataId);
}

/**
 * Watch state of many episodes at once: one lean progress read for the
 * page's episodes — the batched form of `getEpisodeState` — instead of one
 * whole-title read per distinct title. Titles the lean read cannot
 * reproduce keep the whole-title read for that title only: a missing title
 * row (whose whole-title read is the not-found) and an episode whose newest
 * progress rows tie on `updatedAt`, where the whole-title file scan order
 * decides the winner. A movie title has no episode statuses in either read.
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
	const leanMetadataIds = new Set(
		seasons.filter((season) => season.metadataType !== null && season.metadataType !== "movie").map((season) => season.metadataId),
	);
	const rows = await playbackRepository.findEpisodesProgressData(
		unique(items.map((item) => item.episodeId)),
		[...leanMetadataIds],
		profileId,
	);
	const rowsByEpisode = groupBy(rows, (row) => row.episodeId);

	const fallbackMetadataIds = new Set<string>();
	for (const season of seasons) {
		if (season.metadataType === null) fallbackMetadataIds.add(season.metadataId);
	}
	for (const item of items) {
		const metadataId = metadataBySeason.get(item.seasonId);
		if (metadataId === undefined || !leanMetadataIds.has(metadataId)) continue;

		if (sharesLatestUpdatedAt(leanRowsFor(rowsByEpisode, item.episodeId, metadataId))) fallbackMetadataIds.add(metadataId);
	}

	const fallbackEpisodes = new Map(
		await Promise.all(
			[...fallbackMetadataIds].map(async (metadataId) => {
				const data = await playbackRepository.findPlaybackProgressAndSmartPlayData(metadataId, profileId);
				assertFound(data, "Metadata", metadataId);

				return [metadataId, computePlaybackProgress(data).episodes] as const;
			}),
		),
	);

	for (const item of items) {
		const metadataId = metadataBySeason.get(item.seasonId);
		if (metadataId === undefined) {
			states.set(item.episodeId, episodeStateFromItem(getPlaybackItemStatus([])));
			continue;
		}

		const fallback = fallbackEpisodes.get(metadataId);
		if (fallback !== undefined) {
			states.set(item.episodeId, episodeStateFromItem(fallback[item.episodeId]));
			continue;
		}

		const rowsForEpisode = leanRowsFor(rowsByEpisode, item.episodeId, metadataId);
		states.set(
			item.episodeId,
			episodeStateFromItem(
				getPlaybackItemStatus(
					rowsForEpisode.map((row) => ({
						mediaFileId: row.mediaFileId,
						position: row.position,
						duration: row.duration,
						completed: row.completed,
						updatedAt: row.updatedAt.toISOString(),
					})),
				),
			),
		);
	}

	return states;
}
