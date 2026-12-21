import type {
	MediaFilePreferences,
	SeriesPreferences,
	UpdateMediaFilePreferencesBody,
	UpdateSeriesPreferencesBody,
} from "@reelvault/sdk/common";

import { profileStreamPrefsRepository } from "@/repositories/users/profiles/profile-stream-prefs.repository";
import { titleExists } from "@/repositories/users/watched-history/title-history.reader";
import { seriesPreferencesService } from "@/services/playback/preferences/series-preferences.service";
import { type MediaSubtitleDelay, subtitleDelayService } from "@/services/playback/preferences/subtitle-delay.service";
import { nextUpRulesService } from "@/services/playback/queue/next-up-rules.service";
import { allowedMetadataIdsForProfile } from "@/services/users/ratings/profile-rating.service";
import { assertFound } from "@/utils/errors/domain.errors";

/**
 * A series the profile cannot see is a series that does not exist for it: the same
 * 404 the metadata detail answers for a missing or ceiling-hidden title, so a
 * preference read or write cannot confirm a title the catalog hides.
 */
async function assertSeriesVisibleToProfile(metadataId: string, profileId: string): Promise<void> {
	if (!(await titleExists(metadataId))) assertFound(undefined, "Metadata", metadataId);
	if (!(await allowedMetadataIdsForProfile(profileId, [metadataId])).has(metadataId)) assertFound(undefined, "Metadata", metadataId);
}

/** One profile's saved settings for a series, assembled from the specials, order and subtitle-delay stores. */
export async function getSeriesPreferences(metadataId: string, profileId: string): Promise<SeriesPreferences> {
	// awaits: sequential — the visibility verdict decides whether the preference reads run at all
	await assertSeriesVisibleToProfile(metadataId, profileId);

	const [specials, order, delay, rules] = await Promise.all([
		seriesPreferencesService.getSpecialsSettings(metadataId, profileId),
		seriesPreferencesService.getOrderSettings(metadataId, profileId),
		subtitleDelayService.getSeries(metadataId, profileId),
		nextUpRulesService.getRules(profileId),
	]);

	return {
		metadataId,
		specialsPolicy: specials.specialsPolicy,
		specialsCount: specials.specialsCount,
		order,
		subtitleDelayMs: delay.subtitleDelayMs,
		nextUp: { rejected: rules.rejectedSeriesIds.includes(metadataId), rewatch: rules.rewatchSeriesIds.includes(metadataId) },
	};
}

/** Merge-patch: applies only the fields present, then returns the stored state. */
export async function updateSeriesPreferences(
	metadataId: string,
	body: UpdateSeriesPreferencesBody,
	profileId: string,
): Promise<SeriesPreferences> {
	await assertSeriesVisibleToProfile(metadataId, profileId);

	if (body.specialsPolicy !== undefined) {
		await seriesPreferencesService.setSpecialsPolicy(metadataId, body.specialsPolicy, profileId);
	}
	if (body.order !== undefined) {
		await seriesPreferencesService.setEpisodeOrder(
			metadataId,
			{ mode: body.order.mode, episodeIds: body.order.episodeIds ?? [] },
			profileId,
		);
	}
	if (body.subtitleDelayMs === null) {
		await subtitleDelayService.resetSeries(metadataId, profileId);
	} else if (body.subtitleDelayMs !== undefined) {
		await subtitleDelayService.setSeries(metadataId, body.subtitleDelayMs, profileId);
	}
	if (body.nextUp?.rejected !== undefined) {
		await (body.nextUp.rejected
			? nextUpRulesService.rejectSeries(metadataId, profileId)
			: nextUpRulesService.restoreSeries(metadataId, profileId));
	}
	if (body.nextUp?.rewatch !== undefined) {
		await (body.nextUp.rewatch
			? nextUpRulesService.markRewatch(metadataId, profileId)
			: nextUpRulesService.clearRewatch(metadataId, profileId));
	}

	return await getSeriesPreferences(metadataId, profileId);
}

/** The subtitle delay plus the read-only track selection playback saved for the title. */
async function withTrackSelection(mediaFileId: string, profileId: string, delay: MediaSubtitleDelay): Promise<MediaFilePreferences> {
	const resolved = await profileStreamPrefsRepository.findByMediaFile(mediaFileId, profileId);
	const prefs = resolved?.prefs;

	return { ...delay, audioLanguage: prefs?.audioLanguage ?? null, subtitleLanguage: prefs?.subtitleLanguage ?? null };
}

export async function getMediaFilePreferences(mediaFileId: string, profileId: string): Promise<MediaFilePreferences> {
	return await withTrackSelection(mediaFileId, profileId, await subtitleDelayService.getForFile(mediaFileId, profileId));
}

/** Merge-patch: `null` removes the file override so the file falls back to its series. */
export async function updateMediaFilePreferences(
	mediaFileId: string,
	body: UpdateMediaFilePreferencesBody,
	profileId: string,
): Promise<MediaFilePreferences> {
	if (body.subtitleDelayMs === undefined) return await getMediaFilePreferences(mediaFileId, profileId);

	let delay: MediaSubtitleDelay;
	if (body.subtitleDelayMs === null) {
		delay = await subtitleDelayService.resetForFile(mediaFileId, profileId);
	} else {
		delay = await subtitleDelayService.setForFile(mediaFileId, body.subtitleDelayMs, profileId);
	}

	return await withTrackSelection(mediaFileId, profileId, delay);
}
