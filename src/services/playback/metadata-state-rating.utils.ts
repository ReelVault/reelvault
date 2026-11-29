import type { MetadataPlaybackProgress } from "@reelvault/sdk/common";
import type { PlaybackProgressComputeData } from "@/modules/streaming/streaming.types";
import { userRatingsRepository } from "@/repositories/user-ratings.repository";
import { computePlaybackProgress } from "./playback-progress.aggregator";

/** Exact 0–10 value of the active profile's rating for a title. */
async function ratingValueFor(metadataId: string, profileId?: string): Promise<number | null> {
	if (!profileId) return null;

	const rating = await userRatingsRepository.findByProfileAndMetadata(profileId, metadataId);

	return rating?.ratingValue ?? null;
}

/** The metadata state DTO: playback progress plus the profile's exact rating value. */
export async function loadMetadataState(
	metadataId: string,
	profileId: string | undefined,
	load: () => Promise<PlaybackProgressComputeData>,
): Promise<MetadataPlaybackProgress & { ratingValue: number | null }> {
	const [data, ratingValue] = await Promise.all([load(), ratingValueFor(metadataId, profileId)]);

	return { ...computePlaybackProgress(data), ratingValue };
}
