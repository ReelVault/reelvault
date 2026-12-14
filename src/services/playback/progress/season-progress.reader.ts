import type { PlaybackProgressItem, SeasonProgress } from "@reelvault/sdk/common";
import { findCardContentRatings } from "@/repositories/catalog/metadata/content-rating.reader";
import { playbackRepository } from "@/repositories/playback/playback.repository";
import type { SeasonProgressRow } from "@/repositories/playback/progress.repository";
import { resolveProfilePolicy } from "@/services/users/profiles/profile-policy.service";
import { isRatingAllowed } from "@/services/users/ratings/content-rating.service";
import { groupBy, unique } from "@/utils/array/array.utils";
import { getPlaybackItemStatus } from "./playback-status.utils";

const EMPTY_PROGRESS: SeasonProgress = { watchedCount: 0, totalCount: 0, percent: null };

/** The seasons whose episodes the profile may see: a series title above the profile's rating ceiling hides every episode of its seasons. */
async function visibleSeasonIds(seasonIds: readonly string[], profileId: string | undefined): Promise<Set<string>> {
	const [seasons, policy] = await Promise.all([playbackRepository.findSeasonsMetadataIds(seasonIds), resolveProfilePolicy(profileId)]);
	const eligible = seasons.filter((season) => season.metadataType !== null && season.metadataType !== "movie");

	if (policy.allowedRatings === null) return new Set(eligible.map((season) => season.id));

	const ratings = await findCardContentRatings(
		unique(eligible.map((season) => season.metadataId)).map((id) => ({ id, type: "movie" as const })),
	);
	const visibleMetadata = new Set(
		eligible.map((season) => season.metadataId).filter((metadataId) => isRatingAllowed(ratings.get(metadataId), policy)),
	);

	return new Set(eligible.filter((season) => visibleMetadata.has(season.metadataId)).map((season) => season.id));
}

/** One season's counts from its lean rows: regular episodes with a file are the total, the watched ones among them the watched count. */
function countSeasonProgress(rows: readonly SeasonProgressRow[]): SeasonProgress {
	let watchedCount = 0;
	let totalCount = 0;
	for (const episodeRows of groupBy(rows, (row) => row.episodeId).values()) {
		const episode = episodeRows[0];
		if (episode?.episodeType !== "regular") continue;

		const items: PlaybackProgressItem[] = [];
		for (const row of episodeRows) {
			if (row.mediaFileId === null || row.updatedAt === null) continue;

			items.push({
				mediaFileId: row.mediaFileId,
				position: row.position ?? 0,
				duration: row.duration ?? 0,
				completed: row.completed ?? false,
				updatedAt: row.updatedAt.toISOString(),
			});
		}
		if (items.length === 0 && episodeRows.every((row) => row.mediaFileId === null)) continue;

		totalCount++;
		if (getPlaybackItemStatus(items).status === "watched") watchedCount++;
	}

	return {
		watchedCount,
		totalCount,
		percent: totalCount === 0 ? null : Math.round((watchedCount / totalCount) * 100),
	};
}

/**
 * The active profile's watch progress of many seasons in one batch: each
 * season's completed episodes of its playable total — regular episodes with
 * a media file, the same denominator the series progress aggregates use —
 * with `percent` null when nothing is countable. A season whose title the
 * profile's rating ceiling hides counts nothing.
 */
export async function getSeasonProgresses(seasonIds: readonly string[], profileId?: string): Promise<Map<string, SeasonProgress>> {
	const ids = unique(seasonIds);
	const progresses = new Map(ids.map((id) => [id, { ...EMPTY_PROGRESS }]));
	if (ids.length === 0) return progresses;

	const visible = await visibleSeasonIds(ids, profileId);
	if (visible.size === 0) return progresses;

	const rows = await playbackRepository.findSeasonsProgressData([...visible], profileId);
	const rowsBySeason = groupBy(rows, (row) => row.seasonId);
	for (const seasonId of visible) progresses.set(seasonId, countSeasonProgress(rowsBySeason.get(seasonId) ?? []));

	return progresses;
}
