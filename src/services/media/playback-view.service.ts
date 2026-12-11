import type { PlaybackViewResponse } from "@reelvault/sdk/common";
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

/** The SDK playback view plus the server-only chapter list and segment decisions. */
export type PlaybackViewWithChapters = PlaybackViewResponse & {
	/** The probed subtitle flags are server-only extensions of the published subtitle contract. */
	subtitles: PublicSubtitle[];
	/** Effective subtitle shift in milliseconds for the active profile. */
	subtitleDelayMs: number;
	/** Absent when the file has no container chapters. */
	chapters?: PublicMediaChapter[] | undefined;
	segments: SegmentDecision[];
	segmentModes: SegmentModes;
};

export const playbackViewService = {
	serviceName: "PlaybackViewService",
	logger: createLogger("PlaybackViewService"),

	async getPlaybackView(mediaFileId: string, profileId?: string, actionContext?: ResourceActionContext): Promise<PlaybackViewWithChapters> {
		return await runSafely(playbackViewService, "getPlaybackView", async () => {
			assertProfileId(profileId);
			// One statement carries the file, its relation graph, its markers, the
			// root metadata row and (for episode files) the episode with its media
			// files — the detail-page relation load (10 queries) would be pure waste.
			const { mediaFile, metadata, episode, markers, chapters } = await mediaService.getPlaybackContext(mediaFileId);
			assertFound(metadata, "Metadata", mediaFile.metadataId);

			const subtitles = mediaFile.subtitles.map(toPublicSubtitle);

			const [overview, preferences, delay] = await Promise.all([
				playbackProgressService
					.getPlaybackOverview(mediaFile.metadataId, profileId, episode ? { id: episode.id, seasonId: episode.seasonId } : undefined)
					.catch(() => null),
				profilePreferencesRepository.getEffective({ profileId }),
				subtitleDelayService.getForFile(mediaFileId, profileId),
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

			const segmentDecision = decideSegments(markers, preferences);

			return withActions(
				{
					mediaFile,
					metadata,
					episode: episode ?? null,
					markers,
					...(chapters.length > 0 ? { chapters } : {}),
					segments: segmentDecision.segments,
					segmentModes: segmentDecision.modes,
					subtitleDelayMs: delay.subtitleDelayMs,
					subtitles,
					progress,
					nextEpisode,
					effectivePreferences: resolveEffectivePlaybackPreferences(preferences, serverConfig.stream.maxPerStreamBandwidthKbps),
				},
				actionContext && mediaFileActions({ ...actionContext, mediaFile }),
			);
		});
	},
};
