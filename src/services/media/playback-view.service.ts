import type { EpisodeWithRelations, PlaybackViewResponse, PlaybackViewSection } from "@reelvault/sdk/common";
import { serverConfig } from "@/config/server/server.config";
import type { PublicMediaChapter } from "@/integrations/drizzle-orm/utils/media-chapter.mapper";
import { decideSegments, type SegmentDecision, type SegmentModes } from "@/modules/streaming/decisions/segment-decision.resolver";
import { type PublicSubtitle, toPublicSubtitle } from "@/modules/subtitles/core/subtitle.mapper";
import { profilePreferencesRepository } from "@/repositories/users/profiles/profile-preferences.repository";
import { mediaFileActions, type ResourceActionContext, withActions } from "@/services/auth/permissions/resource-actions.service";
import { subtitleDelayService } from "@/services/playback/preferences/subtitle-delay.service";
import { playbackProgressService } from "@/services/playback/progress/playback-progress.service";
import { assertFound, assertProfileId } from "@/utils/errors/domain.errors";
import { createLogger } from "@/utils/logging/logger.utils";
import { runSafely } from "@/utils/safe-execute/safe-execute.utils";
import { mediaService } from "./media-files/media-files.service";
import { resolveEffectivePlaybackPreferences, selectCompatibleProgress } from "./playback-view.utils";

/**
 * The SDK playback view plus the server-only subtitle flags. The core
 * (`mediaFile`, `metadata`, `effectivePreferences`) is always present; every
 * opt-in section is present only when the caller included it.
 */
export type PlaybackViewWithChapters = Omit<
	PlaybackViewResponse,
	"subtitles" | "subtitleDelayMs" | "chapters" | "segments" | "segmentModes"
> & {
	/** The probed subtitle flags are server-only extensions of the published subtitle contract. */
	subtitles?: PublicSubtitle[] | undefined;
	/** Effective subtitle shift in milliseconds for the active profile. */
	subtitleDelayMs?: number | undefined;
	/** Absent when the file has no container chapters. */
	chapters?: PublicMediaChapter[] | undefined;
	segments?: SegmentDecision[] | undefined;
	segmentModes?: SegmentModes | undefined;
};

/** The opt-in sections of the playback view; everything else is core. */
export const PLAYBACK_VIEW_SECTIONS: readonly PlaybackViewSection[] = [
	"episode",
	"markers",
	"subtitles",
	"progress",
	"nextEpisode",
	"actions",
	"chapters",
	"subtitleDelayMs",
	"segments",
	"segmentModes",
];

function wantsSection(include: ReadonlySet<PlaybackViewSection> | undefined, section: PlaybackViewSection): boolean {
	return include?.has(section) ?? false;
}

/** The progress overview, read only when `progress` or `nextEpisode` was asked for. */
async function loadPlaybackOverview(
	wanted: boolean,
	metadataId: string,
	profileId: string | undefined,
	episode: EpisodeWithRelations | undefined,
) {
	if (!wanted) return null;
	return await playbackProgressService
		.getPlaybackOverview(metadataId, profileId, episode ? { id: episode.id, seasonId: episode.seasonId } : undefined)
		.catch(() => null);
}

/** The saved subtitle shift, read only when `subtitleDelayMs` was asked for. */
async function loadSubtitleDelay(wanted: boolean, mediaFileId: string, profileId: string | undefined) {
	if (!wanted) return null;
	return await subtitleDelayService.getForFile(mediaFileId, profileId);
}

/** The computed values behind the opt-in sections, before the `include` filter is applied. */
interface PlaybackViewSectionValues {
	episode: NonNullable<PlaybackViewResponse["episode"]> | null;
	markers: NonNullable<PlaybackViewResponse["markers"]>;
	subtitles: PublicSubtitle[];
	progress: NonNullable<PlaybackViewResponse["progress"]> | null;
	nextEpisode: NonNullable<PlaybackViewResponse["nextEpisode"]> | null;
	chapters: PublicMediaChapter[];
	segments: SegmentDecision[] | undefined;
	segmentModes: SegmentModes | undefined;
	subtitleDelayMs: number | undefined;
}

/** The `include`d sections of the values; the core is added by the caller. */
function includedSections(
	include: ReadonlySet<PlaybackViewSection> | undefined,
	values: PlaybackViewSectionValues,
): Omit<PlaybackViewWithChapters, "mediaFile" | "metadata" | "effectivePreferences" | "actions"> {
	return {
		...(wantsSection(include, "episode") ? { episode: values.episode } : {}),
		...(wantsSection(include, "markers") ? { markers: values.markers } : {}),
		...(wantsSection(include, "subtitles") ? { subtitles: values.subtitles } : {}),
		...(wantsSection(include, "progress") ? { progress: values.progress } : {}),
		...(wantsSection(include, "nextEpisode") ? { nextEpisode: values.nextEpisode } : {}),
		...(wantsSection(include, "chapters") && values.chapters.length > 0 ? { chapters: values.chapters } : {}),
		...(wantsSection(include, "segments") && values.segments ? { segments: values.segments } : {}),
		...(wantsSection(include, "segmentModes") && values.segmentModes ? { segmentModes: values.segmentModes } : {}),
		...(wantsSection(include, "subtitleDelayMs") && values.subtitleDelayMs !== undefined
			? { subtitleDelayMs: values.subtitleDelayMs }
			: {}),
	};
}

export const playbackViewService = {
	serviceName: "PlaybackViewService",
	logger: createLogger("PlaybackViewService"),

	async getPlaybackView(
		mediaFileId: string,
		profileId?: string,
		actionContext?: ResourceActionContext,
		include?: ReadonlySet<PlaybackViewSection>,
	): Promise<PlaybackViewWithChapters> {
		return await runSafely(playbackViewService, "getPlaybackView", async () => {
			assertProfileId(profileId);
			// One statement carries the file, its relation graph, its markers, the
			// root metadata row and (for episode files) the episode with its media
			// files — the detail-page relation load (10 queries) would be pure waste.
			// The core needs the file and the metadata row, so the statement always
			// runs; sections it also carries are filtered out when not requested.
			const { mediaFile, metadata, episode, markers, chapters } = await mediaService.getPlaybackContext(mediaFileId);
			assertFound(metadata, "Metadata", mediaFile.metadataId);

			const [overview, preferences, delay] = await Promise.all([
				loadPlaybackOverview(
					wantsSection(include, "progress") || wantsSection(include, "nextEpisode"),
					mediaFile.metadataId,
					profileId,
					episode,
				),
				profilePreferencesRepository.getEffective({ profileId }),
				loadSubtitleDelay(wantsSection(include, "subtitleDelayMs"), mediaFileId, profileId),
			]);

			// The contract field means "the episode after this one"; the overview
			// derives it from the show data it already loaded. The show-level
			// smart-play suggestion (type "continue") points back at the current
			// file, so it must not leak in as a next-episode target.
			const nextEpisode = overview?.nextEpisode ?? null;

			// The aggregate carries the most recently played version's progress.
			// Fall back to this exact file when that version's runtime differs
			// too much from the file being opened.
			const progress = selectCompatibleProgress(
				[
					episode ? overview?.progress.episodes[episode.id]?.progress : overview?.progress.progress,
					overview?.progress.fileProgress[mediaFileId]?.progress,
				],
				mediaFile.duration,
			);

			const wantsSegments = wantsSection(include, "segments") || wantsSection(include, "segmentModes");
			const segmentDecision = wantsSegments ? decideSegments(markers, preferences) : undefined;

			return withActions(
				{
					mediaFile,
					metadata,
					effectivePreferences: resolveEffectivePlaybackPreferences(preferences, serverConfig.stream.maxPerStreamBandwidthKbps),
					...includedSections(include, {
						episode: episode ?? null,
						markers,
						subtitles: mediaFile.subtitles.map(toPublicSubtitle),
						progress,
						nextEpisode,
						chapters,
						segments: segmentDecision?.segments,
						segmentModes: segmentDecision?.modes,
						subtitleDelayMs: delay?.subtitleDelayMs,
					}),
				},
				wantsSection(include, "actions") && actionContext ? mediaFileActions({ ...actionContext, mediaFile }) : undefined,
			);
		});
	},
};
